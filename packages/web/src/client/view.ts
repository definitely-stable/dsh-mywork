/**
 * The board page and its parts (B-30, B-31, B-33, B-34, B-35).
 *
 * The page reads three sources and owns none — the server's snapshot through
 * the feed, the view state (focused lane, expanded card) through the slot
 * store's `useStore`/`actions` (D18, B-28), and the transient interaction (the
 * drag, the move sheet, the last answer) through the moves store. Persistent choices live in the slot store; local state only manages the
 * inspector presentation, so remounting preserves the selected task.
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

import { createElement as h, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import type {
  AttentionEvidence,
  AttentionRefusalReason,
  BoardCard,
  BoardFactProvenance,
  BoardMoves,
  BoardSnapshot,
  BoardZone,
  EpochMs,
  EvidenceSummary,
  NeedsAttentionReason,
  RezoneTarget,
  SessionLink,
} from '@dsh-mywork/contracts'
import type { BoardBootSelfCheck, BoardFailState } from '../index.ts'
import { BOARD_LANES, LANE_TONES, laneOfState, type BoardLane, type LaneTone } from './board/lanes.ts'
import { BOARD_INSPECTOR_MIN_WIDTH_PX } from './board/layout.ts'
import { createBoardMotion } from './board/motion.ts'
import { createDragScroll } from './board/drag-scroll.ts'
import { isFinal, laneVerdict, needsReason, stepPoint, type DropVerdict, type LaneSlot } from './board/moves.ts'
import {
  BOARD_MOVE_BATCH_MAX,
  EMPTY_SELECTION,
  bulkLegalTargets,
  clearSelection,
  isSelectionAtLimit,
  rangeSelect,
  reconcileSelection,
  selectAllInLane,
  selectedCardsOf,
  toggleSelect,
  type SelectionState,
} from './board/selection.ts'
import {
  cardTabIndex,
  focusDomTarget,
  handleBoardKeyDown,
  handleCardKeyDown,
  resolveEscapeAction,
  resolveFocusTarget,
  resolveRovingFocus,
  type BoardKeyAction,
  type BoardKeyInput,
  type LaneGroupSlice,
} from './board/keyboard.ts'
import type { BoardFeed, EvidenceBodies, FeedLink, FeedState } from './feed.ts'
import { glyph } from './icons.ts'
import type { RefusalCode, Translate, WordKey } from './locales.ts'
import {
  KNOWN_REFUSALS,
  type BoardMoves as MovesHandle,
  type BulkMemberOutcome,
  type BulkNotice,
  type BulkReport,
  type BulkSheet,
  type MovesState,
} from './moves.ts'
import {
  ATTENTION_REFUSALS,
  type AttentionHandle,
  type AttentionInbox,
  type AttentionNotice as AttentionNoticeState,
  type AttentionSheet,
  type AttentionState,
} from './attention.ts'

/** Refusal codes that have their own words; anything else reads as `other`. */
const KNOWN_REFUSAL_WORDS: ReadonlySet<string> = new Set(KNOWN_REFUSALS)

/** Stable no-op subscription for a panel mounted without a boot self-check. */
const NO_BOOT_SUBSCRIPTION = (): (() => void) => () => {}

/** Stable "no fail state" snapshot for a panel mounted without a boot self-check. */
const NO_BOOT_FAIL_STATE = (): BoardFailState | undefined => undefined

/** Attention refusal discriminants that have their own words. */
const ATTENTION_REFUSAL_WORDS: ReadonlySet<string> = new Set(ATTENTION_REFUSALS)

/** Refusal codes the shared dictionary can word, mapped onto its keys. */
const ATTENTION_REFUSAL_KEYS: Readonly<Record<string, RefusalCode>> = Object.freeze({
  STALE_REVISION: 'STALE_REVISION',
  TASK_CONFLICT: 'TASK_CONFLICT',
  REASON_REQUIRED: 'REASON_REQUIRED',
  ADAPTER_UNAVAILABLE: 'ADAPTER_UNAVAILABLE',
  CONTRACT_MISMATCH: 'CONTRACT_MISMATCH',
  LEASE_LOST: 'LEASE_LOST',
  auth: 'auth',
  offline: 'offline',
  other: 'other',
})

/**
 * The words for a move or batch refusal code.
 * @param code - refusal discriminant or `drop.*` key.
 * @param t - translate.
 */
function refusalText(code: string, t: Translate): string {
  if (code.startsWith('drop.')) return t(code as WordKey)
  const key = KNOWN_REFUSAL_WORDS.has(code) ? (code as RefusalCode) : 'other'
  return t(`refusal.${key}`)
}

/**
 * The words for an attention refusal: the discriminator the server put in
 * `details.refusal` when it named one, else the shared refusal dictionary.
 * @param code - refusal discriminant or folded code.
 * @param t - translate.
 */
function attentionRefusalText(code: string, t: Translate): string {
  if (ATTENTION_REFUSAL_WORDS.has(code)) return t(`attention.refusal.${code as AttentionRefusalReason}` as WordKey)
  const key = ATTENTION_REFUSAL_KEYS[code] ?? (KNOWN_REFUSAL_WORDS.has(code) ? (code as RefusalCode) : 'other')
  return t(`refusal.${key}`)
}

/** The trigger a card shows, from the published capability when there is one. */
interface CardTrigger {
  /** The concrete trigger, when one is known. */
  readonly reason?: NeedsAttentionReason
  /** Where it came from, as the server published it — or as far as the snapshot proves it. */
  readonly source?: 'recorded' | 'derived' | 'unrecorded'
  /**
   * Decision the card waits on, when the server named one.
   *
   * LIMIT (T08-F2, Lead-approved): no contract field publishes the attempt
   * state, so a badge built from this fact says "a decision is pending for this
   * card" — what the deployment can prove. It must not be read as "the attempt
   * is `waiting-human`"; a future capability that publishes that state extends
   * the badge from the published value, never from a guessed one.
   */
  readonly decisionId?: string
}

/**
 * The provenance of a card's trigger, as far as the published snapshot proves it
 * (review finding, T08-A independent review).
 *
 * A card capability publishes `reasonSource` outright. A controller that holds
 * no lease publishes no capability at all (`attentionFactsOf` needs the
 * leadership epoch), and the legacy `BoardAttention` carries only the reason and
 * the decision — it cannot say whether the trigger was recorded. The client must
 * not claim "recorded by MyWork" for that: the one derivation the catalogue
 * itself defines (AF §5.2/§5.4: an expired decision on a `needs-attention` task
 * *is* the condition for `human-gate-deadline-exceeded`, and no other reason has
 * a decision-derived condition) is shown as derived when the legacy fact names
 * both that reason and the decision; every other unpublished trigger is honestly
 * "not recorded".
 * @param card - the card.
 * @param trigger - the reason and decision the card published.
 * @returns the provenance, or `undefined` when the card names no trigger.
 */
function provenanceOf(card: BoardCard, trigger: CardTrigger): CardTrigger['source'] {
  const capability = card.capabilities?.resolveAttention
  if (capability !== undefined) return capability.reasonSource
  if (trigger.reason === undefined) return undefined
  if (trigger.reason === 'human-gate-deadline-exceeded' && trigger.decisionId !== undefined) return 'derived'
  return 'unrecorded'
}

/**
 * What a card's attention row says. The capability is the authority the server
 * published (T08-A2); the placement's own `attention` is kept for snapshots
 * from a build that predates it (or a controller that holds no lease).
 * @param card - the card.
 */
function triggerOf(card: BoardCard): CardTrigger {
  const capability = card.capabilities?.resolveAttention
  const decisionId = capability?.decisionId ?? card.attention?.decisionId
  const reason = capability?.reason ?? card.attention?.reason
  const base: CardTrigger = {
    ...(reason === undefined ? {} : { reason }),
    ...(decisionId === undefined ? {} : { decisionId }),
  }
  const source = provenanceOf(card, base)
  return { ...base, ...(source === undefined ? {} : { source }) }
}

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

/** Whether the Host can prove one session link is openable (T10, C3). */
export type SessionNavigationState =
  /** The Host lists the session and it is not archived: opening is allowed. */
  | 'available'
  /** The Host catalog is still loading, so membership is not yet known. */
  | 'loading'
  /** The Host lists the session but it is archived. */
  | 'archived'
  /** The Host does not list the session: removed, foreign, or never seen. */
  | 'unavailable'
  /** This page has no session/workspace services to ask, so membership is unproven. */
  | 'unverified'

/**
 * The guarded session navigation the inspector's session chip uses (T10, C3).
 *
 * The chip opens a session only after the Host's own list proves membership;
 * otherwise it is disabled with the reason, and no URL is ever invented. The
 * plugin mounts without the Host services: every method answers the honest
 * "unverified" then.
 */
export interface SessionNavigation {
  /** Membership state for one session, read from the Host's own list. */
  state(sessionId: string): SessionNavigationState
  /** Open one session through the supported Host navigation; false when it was not proven openable. */
  open(sessionId: string): boolean
}

/** Notice shown when multiselect reaches or is truncated at the server batch limit. */
export interface SelectionLimitNotice {
  readonly max: number
  readonly total?: number
  readonly at: number
}

/** Recorded card location for deterministic focus fallback when a card leaves the board. */
export interface LastFocusLocation {
  readonly taskId: string
  readonly lane: BoardLane
  readonly index: number
}

/** Transient board interaction UI state held outside the persisted slot store. */
export interface BoardUiState {
  readonly selection: SelectionState
  readonly searchQuery: string
  readonly activeTaskId: string | null
  readonly lastFocus: LastFocusLocation | null
  readonly limitNotice: SelectionLimitNotice | null
  readonly selectionAnnouncement?: { readonly text: string; readonly at: number }
}

/** Store handle for transient multiselect, search filter, and roving focus state. */
export interface BoardUiHandle {
  getState(): BoardUiState
  subscribe(listener: () => void): () => void
  setSelection(selection: SelectionState, limitNotice?: SelectionLimitNotice | null): void
  setSearchQuery(query: string): void
  setActiveTaskId(taskId: string | null, lane?: BoardLane | null, index?: number): void
  setLimitNotice(notice: SelectionLimitNotice | null): void
  announceSelection(text: string, at: number): void
}

/**
 * Create a per-mount transient UI store for multiselect, search filter, and
 * roving focus (T12). Kept separate from {@link BoardViewState} so the slot
 * store keeps its exact persisted schema.
 */
export function createBoardUiStore(): BoardUiHandle {
  let state: BoardUiState = Object.freeze({
    selection: EMPTY_SELECTION,
    searchQuery: '',
    activeTaskId: null,
    lastFocus: null,
    limitNotice: null,
  })
  const listeners = new Set<() => void>()
  const publish = (next: BoardUiState): void => {
    state = Object.freeze(next)
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // One broken subscriber must not starve the others.
      }
    }
  }
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setSelection(selection, limitNotice = null) {
      if (state.selection === selection && state.limitNotice === limitNotice) return
      publish({ ...state, selection, limitNotice })
    },
    setSearchQuery(searchQuery) {
      if (state.searchQuery === searchQuery) return
      publish({ ...state, searchQuery })
    },
    setActiveTaskId(activeTaskId, lane, index) {
      const nextLastFocus: LastFocusLocation | null = activeTaskId === null
        ? null
        : lane !== undefined && lane !== null && index !== undefined
          ? { taskId: activeTaskId, lane, index }
          : state.lastFocus
      const sameLast = state.lastFocus === nextLastFocus || (
        state.lastFocus !== null
        && nextLastFocus !== null
        && state.lastFocus.taskId === nextLastFocus.taskId
        && state.lastFocus.lane === nextLastFocus.lane
        && state.lastFocus.index === nextLastFocus.index
      )
      if (state.activeTaskId === activeTaskId && sameLast) return
      publish({ ...state, activeTaskId, lastFocus: nextLastFocus })
    },
    setLimitNotice(limitNotice) {
      if (state.limitNotice === limitNotice) return
      publish({ ...state, limitNotice })
    },
    announceSelection(text, at) {
      publish({ ...state, selectionAnnouncement: Object.freeze({ text, at }) })
    },
  }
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
  /** The attention commands, from the registration's `inject`. */
  readonly attention: AttentionHandle
  /** The guarded session navigation, from the registration's `inject`. */
  readonly sessions: SessionNavigation
  /** The on-demand evidence bodies, from the registration's `inject`. */
  readonly evidenceBodies: EvidenceBodies
  /**
   * The boot capability self-check (E-03 / plan §6D), from the registration's
   * `inject`. Absent when the browser half mounts without a probe; the panel
   * then keeps its existing states.
   */
  readonly bootSelfCheck?: BoardBootSelfCheck
  /** Transient T12 UI store (selection, search, roving focus), from `inject`. */
  readonly ui?: BoardUiHandle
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
  /** Current multiselect state. */
  readonly selection: SelectionState
  /** Active roving-focus card id. */
  readonly activeTaskId: string | null
  /** Visible groups slice for keyboard routing. */
  readonly shownGroups: readonly LaneGroupSlice[]
  /** Whether any card is currently selected. */
  readonly hasSelection: boolean
  /** Single-pointer / keyboard selection toggle handler. */
  readonly onSelectToggle: (taskId: string, lane: BoardLane, shiftKey: boolean) => void
  /** Card focus handler to keep roving tabindex synced. */
  readonly onCardFocus: (taskId: string, lane: BoardLane, index: number) => void
  /** Board keyboard action dispatcher. */
  readonly onCardKeyAction: (action: BoardKeyAction | undefined, event: KeyEvent) => void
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
 * Fold the snapshot into visible lanes, leaving closed history in the snapshot.
 * Each visible card appears once, according to its exact state.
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

/** Whether a card matches the active search/filter query. */
function matchesSearch(card: BoardCard, needle: string): boolean {
  if (needle === '') return true
  return card.taskId.toLowerCase().includes(needle)
    || card.title.toLowerCase().includes(needle)
    || (card.roleId?.toLowerCase().includes(needle) ?? false)
    || (card.assignee?.toLowerCase().includes(needle) ?? false)
    || (card.moveReason?.toLowerCase().includes(needle) ?? false)
}

/** Filter lane groups by the search query while preserving lane order. */
function filterGroups(groups: readonly LaneGroup[], query: string): readonly LaneGroup[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return groups
  return Object.freeze(groups.map(group => Object.freeze({
    ...group,
    cards: Object.freeze(group.cards.filter(card => matchesSearch(card, needle))),
  })))
}

/**
 * The page. Retains the feed while mounted, so the stream is open only while
 * someone is looking at the board.
 * @param props - the seat's share plus the registration's face.
 */
export function BoardPanel(props: BoardPanelProps): ReactElement {
  const { feed, t, actions, moves, attention, sessions, evidenceBodies, bootSelfCheck } = props
  const fallbackUi = useRef<BoardUiHandle | undefined>(undefined)
  if (fallbackUi.current === undefined) fallbackUi.current = createBoardUiStore()
  const ui = props.ui ?? fallbackUi.current
  const uiState = useSyncExternalStore(ui.subscribe, ui.getState)
  const state = useSyncExternalStore(feed.subscribe, feed.getState)
  const interaction = useSyncExternalStore(moves.subscribe, moves.getState)
  const attentionState = useSyncExternalStore(attention.subscribe, attention.getState)
  // The evidence store is read as an external snapshot too: a body arriving while
  // the inspector is open re-renders the panel without remounting it.
  useSyncExternalStore(evidenceBodies.subscribe, evidenceBodies.version)
  // The boot self-check is read the same way: its settled outcome re-renders the
  // panel, so a fail state appears (and a successful retry clears) without a
  // remount. Both fallbacks are module-stable, so the hook order never changes.
  const bootFailState = useSyncExternalStore(
    bootSelfCheck?.subscribe ?? NO_BOOT_SUBSCRIPTION,
    bootSelfCheck?.state ?? NO_BOOT_FAIL_STATE,
  )
  const view = props.useStore(snapshot => snapshot)
  const snapshot = state.snapshot
  const groups = useMemo(() => snapshot === undefined ? [] : groupByLane(snapshot), [snapshot])
  const filteredGroups = useMemo(() => filterGroups(groups, uiState.searchQuery), [groups, uiState.searchQuery])
  const focus = view.focusLane !== null && BOARD_LANES.includes(view.focusLane) ? view.focusLane : null
  const shownGroups = useMemo(
    () => (focus === null ? filteredGroups : filteredGroups.filter(group => group.lane === focus)),
    [filteredGroups, focus],
  )
  const visibleCards = groups.flatMap(group => group.cards)
  const shownCards = shownGroups.flatMap(group => group.cards)
  const selected = visibleCards.find(card => card.taskId === view.expandedCardId)
  const selection = useMemo(() => reconcileSelection(uiState.selection, snapshot), [uiState.selection, snapshot])
  const selectedCards = useMemo(() => selectedCardsOf(snapshot, selection), [snapshot, selection])
  const hasSelection = selectedCards.length > 0
  const resolvedActiveId = useMemo(() => {
    if (uiState.activeTaskId !== null) {
      const prev = uiState.lastFocus?.taskId === uiState.activeTaskId ? uiState.lastFocus : null
      const resolved = resolveFocusTarget(shownGroups, uiState.activeTaskId, prev?.lane ?? focus, prev?.index ?? 0)
      if (resolved.kind === 'card') return resolved.taskId
    }
    return resolveRovingFocus(shownGroups, uiState.activeTaskId)
  }, [shownGroups, uiState.activeTaskId, uiState.lastFocus, focus])
  const boardRef = useRef<HTMLElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)

  const activeScopeLane: BoardLane | null = focus !== null
    ? focus
    : (resolvedActiveId !== null
        ? shownGroups.find(group => group.cards.some(card => card.taskId === resolvedActiveId))?.lane
        : undefined)
      ?? selection.scopeLane
      ?? shownGroups.find(group => group.cards.length > 0)?.lane
      ?? null

  const scopeWords = (scopeLane: BoardLane | null): string =>
    scopeLane !== null ? t(`lane.${scopeLane}`) : t('selection.scopeAll')

  const selectionClock = (): number => moves.now?.() ?? state.now

  const updateSelection = (next: SelectionState, limitNotice: SelectionLimitNotice | null = null): void => {
    const now = selectionClock()
    ui.setSelection(next, limitNotice)
    if (next.selectedIds.length === 0) {
      ui.announceSelection(t('selection.cleared'), now)
    } else {
      ui.announceSelection(t('selection.announced', { n: next.selectedIds.length, scope: scopeWords(next.scopeLane) }), now)
    }
  }

  const applySelectAll = (lane: BoardLane): void => {
    const now = selectionClock()
    const laneCards = shownGroups.find(group => group.lane === lane)?.cards ?? []
    const result = selectAllInLane(laneCards, lane, BOARD_MOVE_BATCH_MAX)
    updateSelection(
      result.state,
      result.truncated ? { max: BOARD_MOVE_BATCH_MAX, total: result.totalInLane, at: now } : null,
    )
  }

  const applyToggleSelect = (taskId: string, lane: BoardLane, shiftKey: boolean): void => {
    const now = selectionClock()
    if (shiftKey) {
      const laneCards = shownGroups.find(group => group.lane === lane)?.cards ?? []
      const next = rangeSelect(selection, laneCards, taskId, lane, BOARD_MOVE_BATCH_MAX)
      updateSelection(next, isSelectionAtLimit(next) ? { max: BOARD_MOVE_BATCH_MAX, at: now } : null)
      return
    }
    const alreadySelected = selection.selectedIds.includes(taskId)
    if (!alreadySelected && isSelectionAtLimit(selection)) {
      ui.setLimitNotice({ max: BOARD_MOVE_BATCH_MAX, at: now })
      ui.announceSelection(t('selection.limit', { max: BOARD_MOVE_BATCH_MAX }), now)
      return
    }
    const next = toggleSelect(selection, taskId, lane, BOARD_MOVE_BATCH_MAX)
    updateSelection(next, isSelectionAtLimit(next) ? { max: BOARD_MOVE_BATCH_MAX, at: now } : null)
  }

  const focusSearch = (): void => {
    const input = searchRef.current ?? (typeof document === 'undefined' ? null : document.querySelector<HTMLInputElement>('[data-mw-search]'))
    input?.focus()
    input?.select?.()
  }

  const handleEscape = (): void => {
    const empty = snapshot === undefined || snapshot.panelState === 'empty' || (snapshot.panelState === 'ready' && visibleCards.length === 0)
    const allCards = snapshot?.zones.flatMap(zone => zone.cards) ?? []
    const visibleSheet = !empty && interaction.sheet !== undefined && allCards.some(card => card.taskId === interaction.sheet?.taskId)
    const visibleAttentionSheet = !empty && attentionState.sheet !== undefined && allCards.some(card => card.taskId === attentionState.sheet?.taskId)
    const target = resolveEscapeAction({
      hasBulkSheet: interaction.bulkSheet !== undefined,
      hasMoveSheet: visibleSheet,
      hasAttentionSheet: visibleAttentionSheet,
      hasInspector: selected !== undefined,
      hasSelection,
      hasBulkReport: interaction.bulkReport !== undefined,
    })
    switch (target) {
      case 'bulk-sheet':
        moves.closeBulkSheet()
        break
      case 'move-sheet':
        moves.closeSheet()
        break
      case 'attention-sheet':
        attention.close()
        break
      case 'inspector':
        if (selected !== undefined) actions.toggleCard(selected.taskId)
        break
      case 'selection':
        updateSelection(clearSelection(), null)
        break
      case 'bulk-report':
        moves.dismissBulkReport()
        break
      case 'none':
        break
    }
  }

  const dispatchKeyAction = (action: BoardKeyAction | undefined, event: KeyEvent): void => {
    if (action === undefined) return
    event.preventDefault()
    event.stopPropagation?.()
    const root = boardRef.current ?? (typeof document === 'undefined' ? null : document)
    switch (action.kind) {
      case 'focus-card': {
        const laneCards = shownGroups.find(group => group.lane === action.lane)?.cards ?? []
        const index = laneCards.findIndex(card => card.taskId === action.taskId)
        ui.setActiveTaskId(action.taskId, action.lane, Math.max(0, index))
        focusDomTarget(root, { kind: 'card', lane: action.lane, taskId: action.taskId }, 'card')
        break
      }
      case 'toggle-select':
        applyToggleSelect(action.taskId, action.lane, false)
        break
      case 'range-select':
        applyToggleSelect(action.taskId, action.lane, true)
        break
      case 'select-all-lane':
        applySelectAll(action.lane)
        break
      case 'clear-selection':
        updateSelection(clearSelection(), null)
        break
      case 'open-move':
        if (hasSelection && selectedCards.length > 0) {
          if (!selectedCards.some(card => interaction.pending.includes(card.taskId))) {
            moves.openBulkMenu(selectedCards)
          }
        } else {
          const card = visibleCards.find(entry => entry.taskId === action.taskId)
          if (card !== undefined && snapshot?.moves !== undefined && !interaction.pending.includes(card.taskId)) {
            moves.openMenu(card)
          }
        }
        break
      case 'step-card': {
        const group = shownGroups.find(entry => entry.cards.some(card => card.taskId === action.taskId))
        const card = group?.cards.find(entry => entry.taskId === action.taskId)
        if (group !== undefined && card !== undefined) {
          const index = group.cards.findIndex(entry => entry.taskId === card.taskId)
          ui.setActiveTaskId(card.taskId, group.lane, Math.max(0, index))
          moves.step(card, group.cards, action.direction)
        }
        break
      }
      case 'open-details':
        actions.toggleCard(action.taskId)
        break
      case 'focus-search':
        focusSearch()
        break
      case 'close-surface':
        handleEscape()
        break
    }
  }

  useEffect(() => {
    if (selection !== uiState.selection) {
      ui.setSelection(selection, selection.selectedIds.length < BOARD_MOVE_BATCH_MAX ? null : uiState.limitNotice)
    }
  }, [selection, uiState.selection, uiState.limitNotice, ui])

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
  const setResolvedActive = (resolved: ReturnType<typeof resolveFocusTarget>): void => {
    if (resolved.kind !== 'card') {
      ui.setActiveTaskId(null)
      return
    }
    const laneCards = shownGroups.find(group => group.lane === resolved.lane)?.cards ?? []
    const index = laneCards.findIndex(card => card.taskId === resolved.taskId)
    ui.setActiveTaskId(resolved.taskId, resolved.lane, Math.max(0, index))
  }

  // Focus follows the card (B-34) with deterministic fallback (next -> prev ->
  // lane header -> all-lanes) via kb-a11y's resolver.
  const returnFocus = interaction.returnFocus
  const returnTo = interaction.returnTo
  useEffect(() => {
    if (returnFocus === undefined || typeof document === 'undefined') return
    // A later answer must not pull the person out of another task's inspector.
    if (selected !== undefined && selected.taskId !== returnFocus) {
      moves.focusReturned()
      return
    }
    const targetId = returnTo === 'card' && uiState.activeTaskId !== null
      ? uiState.activeTaskId
      : returnFocus
    const prev = uiState.lastFocus?.taskId === targetId ? uiState.lastFocus : null
    const resolved = resolveFocusTarget(shownGroups, targetId, prev?.lane ?? focus, prev?.index ?? 0)
    const control = returnTo === 'move' ? 'move' : returnTo === 'toggle' ? 'toggle' : 'card'
    focusDomTarget(boardRef.current ?? document, resolved, control)
    setResolvedActive(resolved)
    moves.focusReturned()
  }, [returnFocus, returnTo, moves, selected?.taskId, shownGroups, focus, ui, uiState.activeTaskId, uiState.lastFocus])

  // The resolve sheet asks for focus back the same way.
  const attentionFocus = attentionState.returnFocus
  useEffect(() => {
    if (attentionFocus === undefined || typeof document === 'undefined') return
    if (selected !== undefined && selected.taskId !== attentionFocus.taskId) {
      attention.focusReturned()
      return
    }
    const prev = uiState.lastFocus?.taskId === attentionFocus.taskId ? uiState.lastFocus : null
    const resolved = resolveFocusTarget(shownGroups, attentionFocus.taskId, prev?.lane ?? focus, prev?.index ?? 0)
    focusDomTarget(boardRef.current ?? document, resolved, 'toggle')
    setResolvedActive(resolved)
    attention.focusReturned()
  }, [attentionFocus, attention, selected?.taskId, shownGroups, focus, ui, uiState.lastFocus])

  // Keep roving focus valid when cards leave the board or filter out.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const activeId = uiState.activeTaskId
    if (activeId === null) return
    if (shownGroups.some(group => group.cards.some(card => card.taskId === activeId))) return
    const prev = uiState.lastFocus?.taskId === activeId ? uiState.lastFocus : null
    const resolved = resolveFocusTarget(shownGroups, activeId, prev?.lane ?? focus, prev?.index ?? 0)
    setResolvedActive(resolved)
    const root = boardRef.current
    const activeEl = document.activeElement
    const lost = activeEl === null
      || activeEl === document.body
      || (root !== null && root.contains(activeEl) && activeEl.closest?.('[data-mw-card]') === null)
    if (lost && interaction.returnFocus === undefined && attentionState.returnFocus === undefined) {
      focusDomTarget(root ?? document, resolved, 'card')
    }
  }, [shownGroups, uiState.activeTaskId, uiState.lastFocus, focus, interaction.returnFocus, attentionState.returnFocus, ui])

  // `offline` is the panel's own word: the controller did not answer at all,
  // which is not the contract's `unavailable` (answered, but no task graph).
  const panelState = snapshot?.panelState ?? (state.link === 'offline' ? 'offline' : 'loading')
  // P-28: a permanent 4xx answer is a terminal error, distinct from a transient
  // `offline`/`reconnecting` link; it is named on the root for automation.
  const connection = state.terminal === true ? 'error' : state.link
  const allCards = snapshot?.zones.flatMap(zone => zone.cards) ?? []
  const context: MoveContext = {
    moves,
    interaction,
    allowed: snapshot?.moves,
    dragged: interaction.dragging === undefined ? undefined : allCards.find(card => card.taskId === interaction.dragging),
    selection,
    activeTaskId: resolvedActiveId,
    shownGroups,
    hasSelection,
    onSelectToggle: applyToggleSelect,
    onCardFocus: (taskId, lane, index) => {
      ui.setActiveTaskId(taskId, lane, index)
    },
    onCardKeyAction: dispatchKeyAction,
  }
  const activeLaneCardCount = activeScopeLane === null
    ? 0
    : (shownGroups.find(group => group.lane === activeScopeLane)?.cards.length ?? 0)
  const children: ReactNode[] = [
    h(Header, {
      key: 'head',
      state,
      groups,
      t,
      view,
      actions,
      context,
      searchQuery: uiState.searchQuery,
      searchRef,
      onSearchChange: (query: string) => ui.setSearchQuery(query),
      onSearchClear: () => {
        ui.setSearchQuery('')
        focusSearch()
      },
      onSearchEscape: () => {
        if (uiState.searchQuery !== '') {
          ui.setSearchQuery('')
        } else {
          const target = resolveFocusTarget(shownGroups, resolvedActiveId, focus, 0)
          focusDomTarget(boardRef.current ?? (typeof document === 'undefined' ? null : document), target, 'card')
        }
      },
      activeScopeLane,
      activeLaneCardCount,
      onSelectAllLane: () => {
        if (activeScopeLane !== null) applySelectAll(activeScopeLane)
      },
    }),
    // The keyboard hint every movable card points at with `aria-describedby`.
    h('span', { key: 'keys', id: MOVE_KEYS_ID, className: 'mw-visually-hidden' }, t('move.keys')),
  ]

  if (bootFailState !== undefined) {
    // A named capability fail state replaces the silent initial states below, so
    // the operator sees why the board is not there and can retry. Real snapshot
    // content stays untouched: it renders only when there is no fail state.
    children.push(h(BoardFailState, {
      key: 'fail',
      state: bootFailState,
      t,
      onRetry: () => {
        bootSelfCheck?.retry()
        void feed.refresh()
      },
    }))
  } else if (snapshot === undefined) {
    children.push(state.link === 'offline' || state.terminal === true
      ? h(BoardState, {
          key: 'state',
          kind: state.terminal === true ? 'error' : 'offline',
          t,
          onRetry: () => void feed.refresh(),
        })
      : h(Skeleton, { key: 'state', t }))
  } else if (snapshot.panelState === 'unavailable') {
    children.push(h(BoardState, { key: 'state', kind: 'unavailable', t, onRetry: () => void feed.refresh() }))
  } else {
    const sheet = interaction.sheet
    const sheetCard = sheet === undefined ? undefined : allCards.find(card => card.taskId === sheet.taskId)
    const attentionSheet = attentionState.sheet
    const attentionSheetCard = attentionSheet === undefined ? undefined : allCards.find(card => card.taskId === attentionSheet.taskId)
    const empty = snapshot.panelState === 'empty' || (snapshot.panelState === 'ready' && visibleCards.length === 0)
    const visibleSheet = !empty && sheetCard !== undefined
    const banner = bannerOf(snapshot, state.now, t)
    if (banner !== undefined) children.push(h(Banner, { key: 'banner', ...banner, t, onRetry: () => void feed.refresh() }))
    // P-28: a dropped stream is non-blocking — the last board stays readable
    // while the recovery attempt and its timestamp are named; only the retry
    // button asks the feed for a fresh read.
    if (connection === 'reconnecting' && banner === undefined) {
      const attemptAt = relativeAge(state.lastAttemptAt ?? state.now, state.now, t)
      children.push(h('div', {
        key: 'reconnect',
        className: 'mw-banner',
        role: 'status',
        'aria-live': 'polite',
        'data-mw-banner': 'reconnecting',
        'data-mw-reconnect-attempts': String(state.reconnectAttempts),
        'data-mw-reconnect-at': String(state.lastAttemptAt ?? state.now),
      },
      h('span', { className: 'mw-banner-mark', 'aria-hidden': 'true' }, glyph('refresh', 14)),
      h('span', null,
        h('strong', null, t('status.reconnecting')),
        ' — ',
        state.reconnectAttempts === 0
          ? t('status.retrySoon')
          : t('status.reconnecting.detail', { n: state.reconnectAttempts }),
        ' ',
        t('status.retryAt', { t: attemptAt })),
      h('button', { type: 'button', className: 'mw-button', onClick: () => void feed.refresh() }, t('banner.retry'))))
    }
    const searchEmpty = !empty && uiState.searchQuery.trim() !== '' && shownCards.length === 0
    // The polite region is always in the document, so a screen reader announces
    // the text put into it rather than missing a region that arrived with it.
    children.push(h(Announcer, {
      key: 'announce',
      notice: interaction.notice,
      resolved: attentionState.notice,
      bulkNotice: interaction.bulkNotice,
      ...(uiState.selectionAnnouncement === undefined ? {} : { selectionAnnouncement: uiState.selectionAnnouncement }),
      snapshot,
      t,
    }))
    if (interaction.notice?.kind === 'refused' && !visibleSheet) {
      children.push(h(Notice, { key: 'notice', notice: interaction.notice, snapshot, moves, t }))
    }
    // A refusal shown inside the open resolve sheet is not repeated below it.
    const resolveAnswer = attentionState.notice
    if (resolveAnswer !== undefined && resolveAnswer.kind !== 'resolved' && attentionSheet === undefined) {
      children.push(h(AttentionNoticeView, { key: 'attention-notice', notice: resolveAnswer, snapshot, attention, t }))
    }
    if (!empty && (hasSelection || uiState.limitNotice !== null)) {
      children.push(h(BulkBar, {
        key: 'bulk-bar',
        selectedCards,
        selection,
        limitNotice: uiState.limitNotice,
        activeScopeLane,
        context,
        t,
        onSelectAllLane: () => {
          if (activeScopeLane !== null) applySelectAll(activeScopeLane)
        },
        onClear: () => updateSelection(clearSelection(), null),
      }))
    }
    if (!empty && interaction.bulkReport !== undefined) {
      children.push(h(BulkReportView, {
        key: 'bulk-report',
        report: interaction.bulkReport,
        snapshot,
        moves,
        t,
      }))
    }
    if (empty) {
      children.push(h(BoardState, { key: 'state', kind: 'empty', t }))
    } else if (searchEmpty) {
      children.push(h('div', { className: 'mw-state', key: 'search-empty', role: 'status' },
        h('p', { className: 'mw-state-body' }, t('search.empty', { query: uiState.searchQuery.trim() })),
        h('button', {
          type: 'button',
          className: 'mw-button',
          onClick: () => {
            ui.setSearchQuery('')
            focusSearch()
          },
        }, t('search.clear'))))
    } else {
      children.push(h('div', { key: 'workspace', className: 'mw-workspace' },
        h(Lanes, { groups: filteredGroups, view, actions, t, now: state.now, context }),
        selected === undefined ? null : h(Inspector, {
          card: selected, laneCards: groups.find(group => group.lane === laneOfState(selected.exactState))?.cards ?? [], t, context,
          attention, attentionState, snapshot, sessions, evidenceBodies, now: state.now,
          onClose: () => actions.toggleCard(selected.taskId),
        })))
      if (interaction.bulkSheet !== undefined) {
        children.push(h(BulkMoveSheetView, { key: 'bulk-sheet', bulk: interaction.bulkSheet, context, t }))
      } else if (sheet !== undefined && sheetCard !== undefined) {
        const laneCards = groups.find(group => group.lane === laneOfState(sheetCard.exactState))?.cards ?? []
        children.push(h(MoveSheetView, { key: 'sheet', card: sheetCard, laneCards, context, snapshot, t }))
      }
      if (attentionSheet !== undefined && attentionSheetCard !== undefined) {
        children.push(h(AttentionDialogView, {
          key: 'attention-sheet', card: attentionSheetCard, sheet: attentionSheet, attention, t,
        }))
      }
    }
    // T10/D-31-4: a deep link to a card absent from the snapshot is not an error.
    // The graph's own answer distinguishes an archived task from an absent one;
    // when no graph can answer, the honest statement is "not on this snapshot",
    // with the focus lane untouched. This sits outside the `empty` branch so an
    // empty board does not silently ignore the URL, and it uses all zones rather
    // than only the visible cards.
    if (view.expandedCardId !== null && !allCards.some(card => card.taskId === view.expandedCardId)) {
      const deepLink = state.deepLink?.taskId === view.expandedCardId ? state.deepLink : undefined
      const deepLinkState = deepLink?.state ?? 'unknown'
      const notice = deepLinkState === 'archived'
        ? t('deepLink.archived')
        : deepLinkState === 'absent'
          ? t('deepLink.absent')
          : t('deepLink.notFound')
      children.push(h('div', {
        key: 'deeplink-missing',
        className: 'mw-banner',
        role: 'status',
        'data-mw-deeplink-missing': view.expandedCardId,
        'data-mw-deeplink-state': deepLinkState,
      },
      h('span', { className: 'mw-banner-mark', 'aria-hidden': 'true' }, glyph('alert', 14)),
      h('span', null, notice),
      h('button', {
        type: 'button',
        className: 'mw-button',
        onClick: () => actions.toggleCard(view.expandedCardId as string),
      }, t('notice.dismiss'))))
    }
  }

  return h('section', {
    ref: boardRef,
    'data-mw-panel': MYWORK_PANEL_ID,
    'data-mw-board': '',
    'data-mw-panel-state': panelState,
    'data-mw-state': panelState,
    'data-mw-connection': connection,
    'data-mw-fail-state': bootFailState,
    'data-mw-dragging': interaction.dragging === undefined ? undefined : '',
    'aria-label': t('board.title'),
    onKeyDown: (event: KeyEvent) => {
      const action = handleBoardKeyDown(toBoardKeyInput(event), { activeLane: activeScopeLane, hasSelection })
      dispatchKeyAction(action, event)
    },
  }, ...children)
}

/** Header: title, live status, flow rail, and search/filter bar. */
function Header(props: {
  readonly state: FeedState
  readonly groups: readonly LaneGroup[]
  readonly view: BoardViewState
  readonly actions: BoardViewActions
  readonly t: Translate
  readonly context: MoveContext
  readonly searchQuery: string
  readonly searchRef: { current: HTMLInputElement | null }
  readonly onSearchChange: (query: string) => void
  readonly onSearchClear: () => void
  readonly onSearchEscape: () => void
  readonly activeScopeLane: BoardLane | null
  readonly activeLaneCardCount: number
  readonly onSelectAllLane: () => void
}): ReactElement {
  const {
    state, groups, t, view, actions, context, searchQuery, searchRef,
    onSearchChange, onSearchClear, onSearchEscape, activeScopeLane, activeLaneCardCount, onSelectAllLane,
  } = props
  const snapshot = state.snapshot
  return h('header', { className: 'mw-head' },
    h('div', { className: 'mw-head-row' },
      h('div', null,
        h('h1', { className: 'mw-title' }, t('board.title')),
        h('p', { className: 'mw-subtitle' }, t('board.subtitle'))),
      h(Status, { link: state.link, snapshot, now: state.now, t })),
    snapshot !== undefined && snapshot.panelState !== 'unavailable'
      ? h('div', { className: 'mw-head-tools' },
        h(FlowRail, { groups, focus: view.focusLane, actions, t, context }),
        h('div', { className: 'mw-search' },
          h('label', { className: 'mw-visually-hidden', htmlFor: 'mw-search-input' }, t('search.label')),
          h('input', {
            id: 'mw-search-input',
            ref: searchRef,
            type: 'search',
            className: 'mw-search-input',
            'data-mw-search': '',
            value: searchQuery,
            placeholder: t('search.placeholder'),
            'aria-label': t('search.label'),
            'aria-keyshortcuts': '/',
            onChange: (event: { readonly target: { readonly value: string } }) => onSearchChange(event.target.value),
            onKeyDown: (event: KeyEvent) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation?.()
                onSearchEscape()
              }
            },
          }),
          searchQuery === ''
            ? null
            : h('button', {
              type: 'button',
              className: 'mw-button mw-search-clear',
              'aria-label': t('search.clear'),
              onClick: onSearchClear,
            }, t('search.clear')),
          activeScopeLane !== null && activeLaneCardCount > 0
            ? h('button', {
              type: 'button',
              className: 'mw-button',
              'aria-keyshortcuts': 'Control+A',
              onClick: onSelectAllLane,
            }, t('selection.selectAll', { lane: t(`lane.${activeScopeLane}`) }))
            : null))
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
 * Status navigation: stable, fully labelled controls with exact counts. Each segment is a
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
      h('span', { className: 'mw-seg-count' }, String(count))))
  }
  return h('nav', { className: 'mw-rail', 'aria-label': t('flow.label'), 'data-mw-focus': focus ?? undefined },
    h('button', {
      type: 'button', className: 'mw-seg mw-all', 'data-mw-all': '',
      'aria-pressed': focus === null || !BOARD_LANES.includes(focus) ? 'true' : 'false', onClick: () => actions.focusLane(null),
    }, t('flow.all'), h('span', { className: 'mw-seg-count' }, String(groups.reduce((n, group) => n + group.cards.length, 0)))),
    ...BOARD_LANES.map(segment))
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
  // shortcut: keep cards mounted for focus/drag; virtualize if 2000-card boards become routine.
  const shown = focus === null ? groups : groups.filter(group => group.lane === focus)
  const laneRoot = useRef<HTMLDivElement | null>(null)
  const motion = useRef<ReturnType<typeof createBoardMotion> | undefined>(undefined)
  useLayoutEffect(() => {
    if (laneRoot.current === null) return
    motion.current ??= createBoardMotion(laneRoot.current)
    motion.current.update(context.interaction.notice, context.interaction.dragging !== undefined)
  }, [groups, focus, context.interaction.notice, context.interaction.dragging])
  useEffect(() => () => motion.current?.dispose(), [])
  useEffect(() => {
    const root = laneRoot.current, dragged = context.dragged
    if (!root || !dragged || typeof requestAnimationFrame !== 'function') return
    const scrolling = createDragScroll(root, (body, y) => {
      const section = body?.closest<HTMLElement>('section[data-mw-lane]')
      const group = groups.find(group => group.lane === section?.getAttribute('data-mw-lane'))
      if (!section || !group || laneVerdict(dragged, group.lane, context.allowed).kind === 'refused') {
        context.moves.hoverAt(undefined)
        return
      }
      context.moves.hoverAt(slotOfEvent({ clientY: y, currentTarget: section, preventDefault() {}, stopPropagation() {} }, group.lane, dragged.taskId, group.cards.length))
    })
    return () => scrolling.dispose()
  }, [groups, context.dragged?.taskId, context.allowed])
  return h('div', { className: 'mw-lane-area', 'data-mw-focused': focus === null ? undefined : '' }, h('div', {
    className: 'mw-lanes', ref: laneRoot, id: 'mw-lanes',
    role: 'group',
    'aria-label': t('board.title'),
    'data-mw-lanes': '',
    style: { '--mw-lane-count': String(shown.length) },
  }, ...shown.map(group => h(Lane, { key: group.lane, group, view, actions, t, now, context }))),
  focus !== null ? null : h('div', { className: 'mw-scroll-controls' },
    ...([-1, 1] as const).map(direction => h('button', {
      key: direction, type: 'button', className: 'mw-icon-button', 'aria-controls': 'mw-lanes',
      'aria-label': t(direction < 0 ? 'flow.previous' : 'flow.next'),
      onClick: () => laneRoot.current?.scrollBy({ left: direction * 276 }),
    }, direction < 0 ? '‹' : '›'))))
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
  const cards = Array.from(nodes).filter(node => node.getAttribute('data-mw-card') !== draggedId)
  let low = 0, high = cards.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const box = cards[mid]!.getBoundingClientRect()
    if (box.top + box.height / 2 < event.clientY) low = mid + 1
    else high = mid
  }
  return { lane, index: low }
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
  let cardIndex = 0
  for (const card of group.cards) {
    const moving = card.taskId === dragged?.taskId
    if (!moving && gap === lineAt) body.push(h('div', { key: 'drop-line', className: 'mw-drop-line', 'aria-hidden': 'true' }))
    body.push(h(Card, {
      key: card.taskId,
      card,
      lane: group.lane,
      index: cardIndex,
      laneCards: group.cards,
      expanded: view.expandedCardId === card.taskId,
      onToggle: () => actions.toggleCard(card.taskId),
      t,
      now,
      context,
    }))
    cardIndex += 1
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
    h('span', { className: 'mw-lane-count' }, String(group.cards.length)),
    // The lane's meaning is the rail segment's tooltip; under the header only
    // the fact that changes how the cards should be read: they are stale.
    group.stale ? h('span', { className: 'mw-lane-hint' }, glyph('clock', 12), t('lane.stale')) : null,
    verdict?.kind === 'refused'
      ? h('span', { className: 'mw-drop-note' }, glyph('alert', 12), t(`drop.${verdict.reason}`))
      : verdict?.kind === 'rezone'
        ? h('span', { className: 'mw-drop-note' }, glyph('move', 12), verdict.states.map(state => t(`state.${state}`)).join(' · '))
        : null),
  h('div', { className: 'mw-lane-body', role: 'list', 'aria-labelledby': headingId },
    group.cards.length === 0 && lineAt === undefined
      ? h('p', { className: 'mw-lane-empty' }, t('lane.empty'))
      : body))
}

/** Highest priority MyWork stores (Beads `P0` inverted, ADR023). */
const PRIORITY_MAX = 4

/**
 * Priority as an explicit value; larger means more urgent. MyWork orders priority higher-first (`Task.priority`,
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
  }, props.t('card.priority.short', { n: level }))
}

/** A key event, compatible with both React synthetic events and DOM/test objects. */
interface KeyEvent {
  readonly key: string
  /** The physical key, independent of the keyboard layout. */
  readonly code?: string
  readonly altKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  readonly isComposing?: boolean
  readonly nativeEvent?: { readonly code?: string; readonly isComposing?: boolean }
  readonly target?: unknown
  readonly currentTarget?: unknown
  preventDefault(): void
  stopPropagation?(): void
}

/** Adapt a React or test key event into {@link BoardKeyInput} for `board/keyboard.ts`. */
function toBoardKeyInput(event: KeyEvent): BoardKeyInput {
  const code = event.code ?? event.nativeEvent?.code
  const isComposing = event.isComposing ?? event.nativeEvent?.isComposing
  return {
    key: event.key,
    ...(code === undefined ? {} : { code }),
    altKey: event.altKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
    ...(isComposing === undefined ? {} : { isComposing }),
    ...(event.target === undefined ? {} : { target: event.target as Exclude<BoardKeyInput['target'], undefined> }),
  }
}

/** One card (B-31), draggable and keyboard-movable on a board that can write (B-34, B-35). */
function Card(props: {
  readonly card: BoardCard
  readonly lane: BoardLane
  readonly index: number
  readonly laneCards: readonly BoardCard[]
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly t: Translate
  readonly now: EpochMs
  readonly context: MoveContext
}): ReactElement {
  const { card, lane, index, expanded, onToggle, t, now, context } = props
  const { moves, interaction, allowed, dragged } = context
  const scheduledDrag = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => { scheduledDrag.current = undefined }, [])
  const confirmation = useRef<HTMLSpanElement | null>(null)
  const answer = interaction.notice
  useEffect(() => {
    if (answer?.kind !== 'moved' || answer.taskId !== card.taskId || Date.now() - answer.at > 1000) return
    if (typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const animation = confirmation.current?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 190, easing: 'ease-out' })
    return () => animation?.cancel()
  }, [answer?.at, card.taskId])
  const pending = interaction.pending.includes(card.taskId)
  const movable = allowed !== undefined && !pending
  const selectedForBulk = context.selection.selectedIds.includes(card.taskId)
  const tabIndex = cardTabIndex(card.taskId, context.activeTaskId)
  // Where a dragged card lands is the lane's to decide, from the pointer's gap
  // between cards (`Lane`); a card is not a drop target of its own.
  const detailsId = `mw-inspector-${card.taskId}`
  const titleId = `mw-card-title-${card.taskId}`
  const meta: ReactNode[] = [h('span', { key: 'id', className: 'mw-card-id' }, card.taskId)]
  if (card.priority !== undefined) meta.push(h(Priority, { key: 'priority', priority: card.priority, t }))
  if (card.roleId !== undefined) meta.push(h('span', { key: 'role', className: 'mw-meta-item' }, glyph('role', 12), card.roleId))
  if (card.attemptCount !== undefined && card.attemptCount > 0) {
    meta.push(h('span', { key: 'attempts', className: 'mw-meta-item' }, glyph('attempt', 12), t('card.attempts', { n: card.attemptCount })))
  }
  if (card.dependsOn.length > 0) meta.push(h('span', { key: 'deps', className: 'mw-meta-item' }, glyph('link', 12), t('card.waiting', { n: card.dependsOn.length })))
  if (card.completedAt !== undefined) {
    meta.push(h('span', { key: 'done', className: 'mw-meta-item' }, glyph('clock', 12), t('card.finished', { t: relativeAge(card.completedAt, now, t) })))
  }
  const title = card.title === '' ? card.taskId : card.title
  const trigger = triggerOf(card)

  return h('div', {
    className: 'mw-card',
    role: 'listitem',
    tabIndex,
    'aria-labelledby': titleId,
    'data-mw-card': card.taskId,
    'data-mw-state': card.exactState,
    'data-mw-tone': toneOfCard(card),
    'data-mw-selected': selectedForBulk ? '' : undefined,
    'data-mw-card-expanded': expanded ? '' : undefined,
    'data-mw-live': isLive(card) && !pending ? '' : undefined,
    'data-mw-attention': trigger.reason ?? (card.exactState === 'needs-attention' ? 'unrecorded' : undefined),
    'data-mw-pending': pending ? '' : undefined,
    'data-mw-dragging': dragged?.taskId === card.taskId ? '' : undefined,
    'aria-busy': pending ? 'true' : undefined,
    draggable: movable ? 'true' : undefined,
    onClick: onToggle,
    onFocus: () => context.onCardFocus(card.taskId, lane, index),
    onDragStart: (event: BoardDragEvent) => {
      if (!movable) return
      event.dataTransfer?.setData?.('text/plain', card.taskId)
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
      // The browser takes the drag image after this handler returns; marking the
      // card as dragged (it dims) right now would put the dimmed card in it.
      const begin = (): void => {
        if (scheduledDrag.current !== begin) return
        scheduledDrag.current = undefined
        moves.beginDrag(card.taskId)
      }
      scheduledDrag.current = begin
      if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(begin)
      else globalThis.setTimeout(begin, 0)
    },
    onDragEnd: () => {
      scheduledDrag.current = undefined
      moves.endDrag()
    },
    onKeyDown: (event: KeyEvent) => {
      const targetEl = event.target as { readonly tagName?: string } | null | undefined
      const nestedButton = targetEl !== null
        && targetEl !== undefined
        && targetEl !== event.currentTarget
        && targetEl.tagName?.toUpperCase() === 'BUTTON'
      if (nestedButton && (event.key === 'Enter' || event.key === ' ' || event.code === 'Space')) {
        return
      }
      const action = handleCardKeyDown(toBoardKeyInput(event), {
        lane,
        taskId: card.taskId,
        groups: context.shownGroups,
        hasSelection: context.hasSelection,
        movable,
      })
      context.onCardKeyAction(action, event)
    },
  },
  h('span', { ref: confirmation, className: 'mw-confirmation', 'aria-hidden': 'true' }),
  h('div', { className: 'mw-card-top' },
    h('span', { className: 'mw-chip', title: t(`state.${card.exactState}`) },
      h('span', { className: 'mw-chip-dot', 'aria-hidden': 'true' }),
      h('span', { className: 'mw-chip-label' }, t(`state.${card.exactState}`))),
    h('span', { className: 'mw-card-tools' },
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
        : null,
      h('button', {
        type: 'button',
        role: 'checkbox',
        className: 'mw-card-select',
        'data-mw-select': card.taskId,
        'aria-checked': selectedForBulk ? 'true' : 'false',
        'aria-label': t('selection.toggle', { title }),
        tabIndex: -1,
        onClick: (event: { readonly shiftKey?: boolean; stopPropagation(): void }) => {
          event.stopPropagation()
          context.onSelectToggle(card.taskId, lane, Boolean(event.shiftKey))
        },
      }, selectedForBulk ? '✓' : ''))),
  h('h3', { className: 'mw-card-title', id: titleId },
    h('button', {
      type: 'button',
      className: 'mw-card-toggle',
      'aria-expanded': expanded ? 'true' : 'false',
      'aria-controls': expanded ? detailsId : undefined,
      'aria-describedby': movable ? MOVE_KEYS_ID : undefined,
      'aria-keyshortcuts': movable ? 'M Alt+ArrowUp Alt+ArrowDown' : undefined,
      title: expanded ? t('card.collapse') : t('card.expand'),
      onClick: (event: { stopPropagation(): void }) => {
        event.stopPropagation()
        onToggle()
      },
    }, title)),
  trigger.reason === undefined
    ? card.exactState === 'needs-attention'
      // The server published no trigger at all: the card says so rather than
      // inventing one (AF §5.4, D-15).
      ? h('div', { className: 'mw-attention' }, h('span', null, glyph('alert', 14)), t('attention.unrecorded'))
      : null
    : h('div', { className: 'mw-attention' },
      h('span', null, glyph('alert', 14)),
      h('span', null,
        t(`attention.${trigger.reason}`),
        trigger.source === 'derived'
          // An inferred trigger is never presented as a recorded one.
          ? h('span', { className: 'mw-attention-derived', 'data-mw-attention-derived': 'derived' }, ' · ', t('attention.derived'))
          : null)),
  // LIMIT (T08-F2, Lead-approved): no contract field publishes the attempt
  // state, so the badge claims only what the deployment can prove — a decision
  // is pending for this card (`capability.decisionId`). It is not a claim that
  // the attempt is `waiting-human`; a future capability that publishes that
  // fact extends the badge from the published value, never from a guessed one.
  trigger.decisionId === undefined
    ? null
    : h('span', { className: 'mw-waiting', 'data-mw-waiting': 'decision', title: t('attention.waiting') },
      glyph('clock', 12), t('attention.waiting')),
  card.moveReason === undefined
    ? null
    : h('p', { className: 'mw-move-reason' }, h('span', { className: 'mw-move-reason-label' }, t('card.reason')), card.moveReason),
  // T10: the card carries only a marker that a live session link exists; the
  // navigable chip lives in the inspector, where the guarded navigation is.
  card.sessions?.some(link => link.active) === true
    ? h('span', { className: 'mw-meta-item mw-card-session', 'data-mw-card-session': '' }, glyph('link', 12), t('card.session'))
    : null,
  h('div', { className: 'mw-card-meta' }, ...meta))
}

/** Responsive inspector: native dialog provides focus trapping on narrow panels. */
function Inspector(props: {
  readonly card: BoardCard
  readonly laneCards: readonly BoardCard[]
  readonly t: Translate
  readonly context: MoveContext
  readonly attention: AttentionHandle
  readonly attentionState: AttentionState
  readonly snapshot: BoardSnapshot
  readonly sessions: SessionNavigation
  readonly evidenceBodies: EvidenceBodies
  readonly now: number
  readonly onClose: () => void
}): ReactElement {
  const { card, t, context, onClose, attention, attentionState, snapshot, sessions, evidenceBodies, now } = props
  const seat = useRef<HTMLDivElement | null>(null)
  const dialog = useRef<HTMLDialogElement | null>(null)
  const [overlay, setOverlay] = useState(false)
  const [closing, setClosing] = useState(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // Layout cleanup runs before a removed inspector loses its focused node.
  useLayoutEffect(() => () => {
    if (typeof document !== 'undefined' && seat.current?.contains(document.activeElement)) {
      if (dialog.current?.open) dialog.current.close()
      document.querySelector<HTMLElement>('[data-mw-all]')?.focus({ preventScroll: true })
    }
  }, [])
  useEffect(() => {
    const board = seat.current?.closest('[data-mw-board]')
    if (board === undefined || board === null || typeof ResizeObserver === 'undefined') return
    const measure = (): void => setOverlay(board.getBoundingClientRect().width < BOARD_INSPECTOR_MIN_WIDTH_PX)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(board)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (overlay) dialog.current?.showModal()
    else seat.current?.querySelector<HTMLElement>('[data-mw-inspector-close]')?.focus({ preventScroll: true })
    return () => { if (dialog.current?.open) dialog.current.close() }
  }, [overlay, card.taskId])
  useEffect(() => {
    setClosing(false)
    return () => clearTimeout(closeTimer.current)
  }, [card.taskId])
  const close = (restore = true, animate = false): void => {
    if (closing) return
    const finish = (): void => {
      if (dialog.current?.open) dialog.current.close()
      onClose()
      if (!restore || typeof document === 'undefined') return
      const source = [...document.querySelectorAll<HTMLElement>('[data-mw-card]')].find(node => node.getAttribute('data-mw-card') === card.taskId)
      const target = source?.querySelector<HTMLElement>('.mw-card-toggle') ?? document.querySelector<HTMLElement>('[data-mw-all]')
      target?.focus({ preventScroll: true })
    }
    if (animate && typeof matchMedia !== 'undefined' && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setClosing(true)
      closeTimer.current = setTimeout(finish, 150)
    } else finish()
  }
  const id = `mw-inspector-${card.taskId}`
  const trigger = triggerOf(card)
  const capability = card.capabilities?.resolveAttention
  // The inspector footer shows a command the deployment publishes and the card
  // was given a capability for, and nothing the client infers from the card's
  // state, lane or trigger name (§T08:406, D-05..D-08).
  const resolveOffered = capability !== undefined
    && snapshot.commands?.includes('task.resolve-attention') === true
    && snapshot.workspaceId !== undefined
  const resolvePending = attentionState.pending.includes(card.taskId)
  const resolving = attentionState.sheet?.taskId === card.taskId
  const inbox = attentionState.inbox?.taskId === card.taskId ? attentionState.inbox : undefined
  // The decision inbox is read when the inspector opens on a card whose attempt
  // may wait on a person. The store guards against a second read of the same
  // card, so a renderer that runs effects on every pass asks the server once.
  useEffect(() => {
    if (card.exactState !== 'needs-attention' || snapshot.workspaceId === undefined) return
    if (inbox !== undefined) return
    attention.loadInbox(card, snapshot.workspaceId)
  }, [card, card.taskId, card.exactState, snapshot.workspaceId, inbox, attention])
  const attentionBody = trigger.reason === undefined
    ? card.exactState === 'needs-attention'
      ? h('div', { className: 'mw-attention', 'data-mw-tone': 'danger', 'data-mw-attention': 'unrecorded' },
        glyph('alert', 14),
        h('div', null,
          h('div', null, t('attention.unrecorded')),
          h('p', { className: 'mw-attention-body' }, t('attention.unrecorded.body'))))
      : null
    : h('div', { className: 'mw-attention', 'data-mw-tone': 'danger' },
      glyph('alert', 14),
      h('span', null,
        t(`attention.${trigger.reason}`),
        trigger.source === 'derived'
          ? h('span', { className: 'mw-attention-derived', 'data-mw-attention-derived': 'derived' }, ' · ', t('attention.derived'))
          : null))
  const footer: ReactNode[] = []
  if (context.allowed !== undefined && !context.interaction.pending.includes(card.taskId)) {
    footer.push(h('button', { key: 'move', type: 'button', className: 'mw-button', onClick: () => { close(false); context.moves.openMenu(card) } }, glyph('move', 14), t('details.move')))
  }
  if (resolveOffered && capability !== undefined) {
    footer.push(h('div', {
      key: 'resolve',
      className: 'mw-attention-actions',
      ...(capability.actions.length === 0 ? {} : { 'data-mw-attention-actions': '' }),
    },
    ...capability.actions.map(action => h('button', {
      key: action.action,
      type: 'button',
      className: 'mw-button mw-attention-action',
      'data-mw-attention-action': action.action,
      disabled: resolvePending || resolving,
      'aria-busy': resolvePending ? 'true' : undefined,
      onClick: () => attention.open(card, action.action),
    }, t(`attention.action.${action.action}`))),
    // The evidence an absent action is waiting on, token by token: the card
    // explains what is missing instead of guessing (§7.5).
    capability.missing.length === 0
      ? null
      : h('p', {
        key: 'missing',
        className: 'mw-attention-missing',
        'data-mw-attention-missing': capability.missing.join(' '),
      }, t('attention.missing.title'), ' ',
      ...capability.missing.map((evidence: AttentionEvidence, index: number) =>
        h('span', { key: evidence }, index === 0 ? '' : ', ', t(`attention.missing.${evidence}`)))),
    capability.actions.length === 0 && capability.missing.length === 0
      ? h('p', { key: 'none', className: 'mw-attention-missing' }, t('attention.none'))
      : null))
  }
  const contents = [
    h('header', { key: 'head', className: 'mw-inspector-head' },
      h('div', null, h('span', { className: 'mw-inspector-eyebrow' }, t('details.title')), h('span', { className: 'mw-card-id' }, card.taskId)),
      h('button', { type: 'button', className: 'mw-icon-button', 'data-mw-inspector-close': '', 'aria-label': t('card.collapse'),
        onClick: (event?: { readonly detail?: number }) => close(true, (event?.detail ?? 0) > 0),
      }, glyph('close', 16))),
    h('div', { key: 'body', className: 'mw-inspector-scroll' },
      h('h2', { id: `${id}-title`, className: 'mw-inspector-title' }, card.title || card.taskId),
      h(SessionChip, { key: 'session', card, sessions, t }),
      attentionBody,
      card.moveReason === undefined ? null : h('p', { className: 'mw-inspector-reason' }, h('strong', null, t('card.reason')), card.moveReason),
      h(CardDetails, { card, id: `${id}-facts`, t }),
      h(EvidenceList, { key: 'evidence', card, evidenceBodies, t, now }),
      card.exactState === 'needs-attention' && (inbox !== undefined || capability?.decisionId !== undefined)
        ? h(DecisionInbox, { key: 'inbox', inbox, attention, t })
        : null),
    footer.length === 0 ? null : h('footer', { key: 'actions', className: 'mw-inspector-actions' }, ...footer),
  ]
  return h('div', { className: 'mw-inspector-seat', ref: seat, 'data-mw-closing': closing ? '' : undefined },
    h(overlay ? 'dialog' : 'aside', {
      ref: overlay ? dialog : undefined, className: 'mw-inspector', id, 'data-mw-inspector': card.taskId,
      'aria-labelledby': `${id}-title`,
      onCancel: (event: { preventDefault(): void }) => { event.preventDefault(); close() },
      onKeyDown: (event: KeyEvent) => {
        if (!overlay && event.key === 'Escape') { event.preventDefault(); event.stopPropagation?.(); close(); return }
        if (context.allowed === undefined || context.interaction.pending.includes(card.taskId) || event.ctrlKey || event.metaKey) return
        const isM = event.code === 'KeyM' || event.key === 'm' || event.key === 'M'
        if (isM && !event.altKey && !event.shiftKey) {
          event.preventDefault(); event.stopPropagation?.(); close(false); context.moves.openMenu(card)
        } else if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault(); event.stopPropagation?.(); close(false); context.moves.step(card, props.laneCards, event.key === 'ArrowUp' ? -1 : 1)
        }
      },
      onClick: overlay ? (event: { readonly target: EventTarget; readonly currentTarget: HTMLDialogElement; readonly clientX: number; readonly clientY: number }) => {
        const box = event.currentTarget.getBoundingClientRect()
        if (event.target === event.currentTarget && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom)) close(true, true)
      } : undefined,
    }, ...contents))
}

/** The facts behind the selected card. */
function CardDetails(props: { readonly card: BoardCard; readonly id: string; readonly t: Translate }): ReactElement {
  const { card, id, t } = props
  const rows: ReactNode[] = []
  const row = (key: string, label: string, value: string): void => {
    rows.push(h('dt', { key: `${key}-t` }, label), h('dd', { key: `${key}-d` }, value))
  }
  row('state', t('details.state'), t(`state.${card.exactState}`))
  if (card.exactState === 'needs-attention') {
    const trigger = triggerOf(card)
    // The provenance row never claims more than the snapshot proves: without a
    // published capability it is the legacy fact's reason (or "not recorded"),
    // not an assumption that MyWork recorded the trigger (review finding).
    const source = trigger.source
    row('attention', t('attention.reason'), trigger.reason === undefined ? t('attention.unrecorded') : t(`attention.${trigger.reason}`))
    if (source !== undefined) row('attention-source', t('attention.source'), t(`attention.source.${source}`))
    if (trigger.decisionId !== undefined) row('attention-decision', t('attention.decisionId'), trigger.decisionId)
  }
  // T10: the facts the batched read published, each row rendered from the
  // server's value — the inspector never derives a state from a lane or a name.
  if (card.attemptCount !== undefined) row('attempt-count', t('details.attemptCount'), String(card.attemptCount))
  if (card.attempt !== undefined) {
    row('attempt-id', t('details.attemptId'), card.attempt.attemptId)
    row('attempt-state', t('details.attemptState'), t(`attemptState.${card.attempt.state}` as WordKey))
    row('attempt-live', t('details.attemptStatus'), card.attempt.live ? t('details.live') : t('details.settled'))
  }
  if (card.review !== undefined) {
    row('review-id', t('details.review'), card.review.reviewId)
    row('review-state', t('details.reviewState'), t(`reviewState.${card.review.state}` as WordKey))
  }
  if (card.decision !== undefined) {
    row('decision-id', t('details.decision'), card.decision.decisionId)
    row('decision-state', t('details.decisionState'), t(`decisionState.${card.decision.state}` as WordKey))
    if (card.decision.choice !== undefined) row('decision-choice', t('details.decisionChoice'), card.decision.choice)
  }
  if (card.integration !== undefined) {
    row('integration-id', t('details.integration'), card.integration.operationId)
    row('integration-state', t('details.integrationState'), t(`integrationState.${card.integration.state}` as WordKey))
    if (card.integration.landedHeadSha !== undefined) row('integration-head', t('details.integrationHead'), card.integration.landedHeadSha)
    if (card.integration.attentionReason !== undefined) row('integration-attention', t('attention.reason'), card.integration.attentionReason)
  }
  if (card.roleId !== undefined) row('role', t('card.role'), card.roleId)
  if (card.assignee !== undefined) row('holder', t('details.holder'), card.assignee)
  if (card.activeAttemptId !== undefined) row('attempt', t('details.activeAttempt'), card.activeAttemptId)
  if (card.dependsOn.length > 0) row('deps', t('card.dependsOn'), card.dependsOn.join(', '))
  if (card.epicId !== undefined) row('epic', t('details.epic'), card.epicId)
  // The provenance of every fact family the batched read answered for: a person
  // can tell "this task has no attempt" from "the queue could not be read".
  const provenance = card.provenance
  if (provenance !== undefined) {
    const families: readonly [keyof NonNullable<BoardCard['provenance']>, string][] = [
      ['attempt', 'details.provenance.attempt'],
      ['review', 'details.provenance.review'],
      ['decision', 'details.provenance.decision'],
      ['integration', 'details.provenance.integration'],
      ['evidence', 'details.provenance.evidence'],
      ['sessions', 'details.provenance.sessions'],
    ]
    const present = families.filter(([family]) => provenance[family] !== undefined)
    if (present.length > 0) {
      rows.push(h('dt', { key: 'provenance-t' }, t('details.provenance')))
      rows.push(h('dd', { key: 'provenance-d', className: 'mw-provenance' },
        ...present.map(([family, label]) => h('span', {
          key: family, className: 'mw-provenance-item', 'data-mw-provenance': family,
        }, `${t(label as WordKey)}: ${provenanceText(provenance[family] as BoardFactProvenance, t)}`))))
    }
  }
  return h('div', { className: 'mw-details', id }, h('dl', null, ...rows))
}

/**
 * The words for one fact family's source.
 * @param source - the provenance the server published.
 * @param t - translate.
 */
function provenanceText(source: BoardFactProvenance, t: Translate): string {
  return t(`provenance.${source}` as WordKey)
}

/**
 * The card's live-session chip (T10, C3).
 *
 * A chip is offered only for a link the server published, and it opens the
 * session only when the Host's own list proves membership. Otherwise it is
 * disabled and says why — a removed, foreign or archived session never becomes a
 * navigable URL, and this page invents none.
 */
function SessionChip(props: {
  readonly card: BoardCard
  readonly sessions: SessionNavigation
  readonly t: Translate
}): ReactElement | null {
  const { card, sessions, t } = props
  const link: SessionLink | undefined = card.sessions?.[0]
  if (link === undefined) return null
  const state = sessions.state(link.sessionId)
  const openable = state === 'available'
  const disabledReason = t(`session.state.${state}` as WordKey)
  const live = link.activeReason === undefined
    ? link.active ? t('session.active') : t('session.inactive')
    : t(`session.reason.${link.activeReason}` as WordKey)
  return h('div', {
    className: 'mw-session',
    'data-mw-session': link.sessionId,
    'data-mw-session-state': state,
    'data-mw-session-active': link.active ? '' : undefined,
  },
  h('button', {
    type: 'button',
    className: 'mw-button mw-session-open',
    disabled: !openable,
    title: openable ? t('session.open') : disabledReason,
    'aria-label': openable ? t('session.open') : `${t('session.open')}: ${disabledReason}`,
    onClick: () => {
      if (!openable) return
      sessions.open(link.sessionId)
    },
  }, glyph('link', 12), t('session.open')),
  h('span', { className: 'mw-session-id' }, link.sessionId),
  h('span', { className: 'mw-session-reason', 'data-mw-session-reason': link.activeReason ?? (link.active ? 'live' : 'inactive') }, live),
  openable ? null : h('span', { className: 'mw-session-disabled', 'data-mw-session-disabled': state }, disabledReason))
}

/**
 * The evidence refs the card's latest review package names (T10, C4).
 *
 * Metadata only: the snapshot never carries a body. Each row reads its body on
 * demand from the bounded, authenticated evidence route — scoped to the card's
 * task **and workspace** (review fix F5; without a workspace the read is not
 * offered) — and a refusal is shown as the server's code rather than retried in
 * a loop. The display class is worded from the closed locale key set; the raw
 * package role stays visible beside it, so the row never mislabels the artifact.
 */
function EvidenceList(props: {
  readonly card: BoardCard
  readonly evidenceBodies: EvidenceBodies
  readonly t: Translate
  readonly now: number
}): ReactElement | null {
  const { card, evidenceBodies, t, now } = props
  const evidence: readonly EvidenceSummary[] | undefined = card.evidence
  if (evidence === undefined || evidence.length === 0) return null
  const workspaceId = card.workspaceId
  return h('section', { className: 'mw-evidence', 'data-mw-evidence': '' },
    h('h3', { className: 'mw-evidence-title' }, t('evidence.title')),
    h('ul', { className: 'mw-evidence-list' }, ...evidence.map(item => {
      const bodyState = evidenceBodies.stateOf(item.artifactId)
      const loading = bodyState?.phase === 'loading'
      const loadable = item.available && workspaceId !== undefined
      return h('li', {
        key: item.artifactId,
        className: 'mw-evidence-item',
        'data-mw-evidence-item': item.artifactId,
        'data-mw-evidence-kind': item.kind,
      },
      h('div', { className: 'mw-evidence-head' },
        // The display class is worded from the closed locale key set and anchored
        // as a machine word, so a test can tell the localised class word from the
        // raw package role beside it (review fix N4).
        h('span', { className: 'mw-evidence-class', 'data-mw-evidence-class': item.kind }, t(`evidence.kind.${item.kind}` as WordKey)),
        h('span', { className: 'mw-evidence-label' }, item.label),
        h('time', {
          className: 'mw-evidence-at',
          dateTime: new Date(item.at).toISOString(),
          'data-mw-evidence-at': String(item.at),
        }, t('evidence.at', { t: relativeAge(item.at, now, t) })),
        loadable
          ? h('button', {
            type: 'button',
            className: 'mw-button mw-evidence-load',
            'data-mw-evidence-load': item.artifactId,
            disabled: loading,
            'aria-busy': loading ? 'true' : undefined,
            onClick: () => evidenceBodies.load(card.taskId, workspaceId, item.artifactId),
          }, loading ? t('evidence.loading') : t('evidence.load'))
          : h('span', { className: 'mw-evidence-unavailable', 'data-mw-evidence-unavailable': item.artifactId }, t('evidence.unavailable'))),
      bodyState?.phase === 'loaded'
        ? h('pre', { className: 'mw-evidence-body', 'data-mw-evidence-body': item.artifactId }, bodyState.body.text)
        : null,
      bodyState?.phase === 'refused'
        ? h('p', { className: 'mw-evidence-refused', 'data-mw-evidence-refused': bodyState.code }, t('evidence.refused'))
        : null)
    })))
}

/** The name a notice uses for its card: the title, or the id. */
function nameOf(snapshot: BoardSnapshot, taskId: string): string {
  const card = snapshot.zones.flatMap(zone => zone.cards).find(entry => entry.taskId === taskId)
  return card === undefined || card.title === '' ? taskId : card.title
}

/**
 * The live regions: one polite region (moves, resolved attention, selection
 * changes, and clean bulk results) and one assertive region (bulk results with
 * refusals or unknown outcomes). Always present in the document so screen
 * readers announce updates reliably.
 */
function Announcer(props: {
  readonly notice: MovesState['notice']
  readonly resolved: AttentionNoticeState | undefined
  readonly bulkNotice: BulkNotice | undefined
  readonly selectionAnnouncement?: { readonly text: string; readonly at: number }
  readonly snapshot: BoardSnapshot
  readonly t: Translate
}): ReactElement {
  const { notice, resolved, bulkNotice, selectionAnnouncement, snapshot, t } = props
  const moved = notice?.kind !== 'moved'
    ? ''
    : notice.position !== undefined
      ? t('notice.reordered', { title: nameOf(snapshot, notice.taskId), n: notice.position.n, of: notice.position.of })
      : t('notice.moved', { title: nameOf(snapshot, notice.taskId), state: t(`state.${notice.code}` as WordKey) })
  const resolvedWords = resolved?.kind !== 'resolved' || resolved.toState === undefined
    ? ''
    : t('attention.resolved', { title: nameOf(snapshot, resolved.taskId), state: t(`state.${resolved.toState}`) })
  const bulkWords = bulkNotice === undefined
    ? ''
    : t('bulk.summary', {
        state: t(`state.${bulkNotice.target}` as WordKey),
        succeeded: bulkNotice.succeeded,
        replayed: bulkNotice.replayed,
        refused: bulkNotice.refused,
        unknown: bulkNotice.unknown,
      })
  const bulkAssertive = bulkNotice !== undefined && (bulkNotice.refused > 0 || bulkNotice.unknown > 0)
  const candidates: readonly { readonly text: string; readonly at: number }[] = [
    ...(selectionAnnouncement === undefined || selectionAnnouncement.text === '' ? [] : [selectionAnnouncement]),
    ...(moved === '' ? [] : [{ text: moved, at: notice?.at ?? 0 }]),
    ...(resolvedWords === '' ? [] : [{ text: resolvedWords, at: resolved?.at ?? 0 }]),
    ...(!bulkAssertive && bulkWords !== '' ? [{ text: bulkWords, at: bulkNotice?.at ?? 0 }] : []),
  ]
  const latest = candidates.reduce<{ readonly text: string; readonly at: number } | undefined>(
    (best, item) => (best === undefined || item.at >= best.at ? item : best),
    undefined,
  )
  return h(Fragment, null,
    h('div', { className: 'mw-visually-hidden', role: 'status', 'aria-live': 'polite' },
      latest === undefined ? null : h('span', { key: String(latest.at) }, latest.text)),
    h('div', { className: 'mw-visually-hidden mw-live-assertive', 'aria-live': 'assertive', 'aria-atomic': 'true' },
      bulkAssertive ? h('span', { key: String(bulkNotice?.at ?? 0) }, bulkWords) : null))
}

/** Visible selection summary, explicit scope, batch limit guard, and bulk actions (T12). */
function BulkBar(props: {
  readonly selectedCards: readonly BoardCard[]
  readonly selection: SelectionState
  readonly limitNotice: SelectionLimitNotice | null
  readonly activeScopeLane: BoardLane | null
  readonly context: MoveContext
  readonly t: Translate
  readonly onSelectAllLane: () => void
  readonly onClear: () => void
}): ReactElement {
  const { selectedCards, selection, limitNotice, activeScopeLane, context, t, onSelectAllLane, onClear } = props
  const { moves, interaction, allowed } = context
  const count = selectedCards.length
  const bulkBusy = interaction.bulkSheet?.sending === true
    || interaction.bulkReport?.sending === true
    || selectedCards.some(card => interaction.pending.includes(card.taskId))
  const legalTargets = useMemo(() => bulkLegalTargets(selectedCards, allowed), [selectedCards, allowed])
  const scopeLabel = selection.scopeLane !== null ? t(`lane.${selection.scopeLane}`) : t('selection.scopeAll')
  const showLimit = isSelectionAtLimit(selection) || limitNotice !== null
  const limitText = limitNotice?.total !== undefined
    ? t('selection.truncated', { max: limitNotice.max, total: limitNotice.total })
    : t('selection.limit', { max: BOARD_MOVE_BATCH_MAX })
  return h('div', {
    className: 'mw-bulk-bar',
    role: 'region',
    'aria-label': t('bulk.title', { n: count }),
    'data-mw-bulk-bar': '',
  },
  h('div', { className: 'mw-bulk-info' },
    h('span', { className: 'mw-bulk-count' }, t('selection.count', { n: count })),
    count > 0
      ? h('span', { className: 'mw-bulk-scope', 'data-mw-bulk-scope': selection.scopeLane ?? 'multi' },
        t('selection.scope', { scope: scopeLabel }))
      : null,
    showLimit
      ? h('span', { className: 'mw-bulk-limit', 'data-mw-bulk-limit': '' }, limitText)
      : null),
  h('div', { className: 'mw-bulk-actions' },
    allowed !== undefined && count > 0
      ? h('button', {
          type: 'button',
          className: 'mw-button mw-button-primary',
          disabled: bulkBusy,
          'aria-busy': bulkBusy ? 'true' : undefined,
          onClick: () => moves.openBulkMenu(selectedCards),
        }, t('bulk.move', { n: count }))
      : null,
    allowed !== undefined && count > 0
      ? (legalTargets.length === 0
          ? h('span', { className: 'mw-bulk-limit' }, t('bulk.none'))
          : legalTargets.map((target: RezoneTarget) => h('button', {
              key: target,
              type: 'button',
              className: 'mw-button',
              disabled: bulkBusy,
              onClick: () => {
                moves.openBulkMenu(selectedCards)
                moves.chooseBulk(target)
              },
            }, t(`state.${target}`))))
      : null,
    activeScopeLane !== null
      ? h('button', {
          type: 'button',
          className: 'mw-button',
          onClick: onSelectAllLane,
        }, t('selection.selectAll', { lane: t(`lane.${activeScopeLane}`) }))
      : null,
    count > 0
      ? h('button', {
          type: 'button',
          className: 'mw-button',
          onClick: onClear,
        }, t('selection.clear'))
      : null))
}

/** Per-card mixed outcome report for a batch move, with replay-safe retry (T12). */
function BulkReportView(props: {
  readonly report: BulkReport
  readonly snapshot: BoardSnapshot
  readonly moves: MovesHandle
  readonly t: Translate
}): ReactElement {
  const { report, snapshot, moves, t } = props
  let succeeded = 0
  let replayed = 0
  let refused = 0
  let unknown = 0
  for (const outcome of report.outcomes) {
    if (outcome.status === 'succeeded') succeeded += 1
    else if (outcome.status === 'replayed') replayed += 1
    else if (outcome.status === 'refused') refused += 1
    else unknown += 1
  }
  const sending = report.sending === true
  return h('section', {
    className: 'mw-bulk-results',
    role: 'region',
    'aria-label': t('bulk.title', { n: report.outcomes.length }),
    'data-mw-bulk-report': report.canRetry ? 'partial' : 'done',
    'aria-busy': sending ? 'true' : undefined,
  },
  h('div', { className: 'mw-bulk-results-head' },
    h('span', { className: 'mw-bulk-count' }, t('bulk.summary', {
      state: t(`state.${report.target}` as WordKey),
      succeeded,
      replayed,
      refused,
      unknown,
    })),
    h('div', { className: 'mw-bulk-actions' },
      report.canRetry
        ? h('button', {
            type: 'button',
            className: 'mw-button mw-button-primary',
            disabled: sending,
            'aria-busy': sending ? 'true' : undefined,
            onClick: () => moves.retryBulk(),
          }, sending ? t('bulk.sending', { n: report.outcomes.length }) : t('bulk.retry'))
        : null,
      h('button', {
        type: 'button',
        className: 'mw-button',
        disabled: sending,
        onClick: () => moves.dismissBulkReport(),
      }, t('bulk.dismiss')))),
  report.error === undefined
    ? null
    : h('p', { className: 'mw-sheet-error', role: 'alert', 'data-mw-refusal': report.error },
      glyph('alert', 14), refusalText(report.error, t)),
  h('ul', { className: 'mw-bulk-list' }, ...report.outcomes.map((outcome: BulkMemberOutcome) => h('li', {
    key: outcome.operationId || outcome.taskId,
    className: 'mw-bulk-item',
    'data-mw-bulk-outcome': outcome.status,
  },
  h('span', { className: 'mw-card-id' }, outcome.taskId),
  h('span', null, nameOf(snapshot, outcome.taskId)),
  h('span', null,
    t(`bulk.outcome.${outcome.status}` as WordKey),
    outcome.code === undefined ? '' : ` — ${refusalText(outcome.code, t)}`)))))
}

/** Bulk move dialog for choosing an intersected target and optional reason (T12). */
function BulkMoveSheetView(props: {
  readonly bulk: BulkSheet
  readonly context: MoveContext
  readonly t: Translate
}): ReactElement {
  const { bulk, context, t } = props
  const { moves, allowed, interaction } = context
  const headingId = 'mw-bulk-sheet-title'
  const sending = bulk.sending === true
  const busy = sending || bulk.taskIds.some(id => interaction.pending.includes(id))
  const body: ReactNode[] = []
  if (bulk.truncated !== undefined) {
    body.push(h('p', { key: 'truncated', className: 'mw-bulk-limit', 'data-mw-bulk-limit': '' },
      t('selection.truncated', { max: bulk.truncated.max, total: bulk.truncated.total })))
  }
  if (bulk.error !== undefined) {
    body.push(h('p', { key: 'error', className: 'mw-sheet-error', role: 'alert', 'data-mw-refusal': bulk.error },
      glyph('alert', 14), refusalText(bulk.error, t)))
  }
  if (bulk.chosen !== undefined) {
    const chosen = bulk.chosen
    const reasonId = 'mw-bulk-sheet-reason'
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
        value: bulk.reason,
        placeholder: t(`move.reason.${chosen}`),
        onChange: (event: { readonly target: { readonly value: string } }) => moves.setBulkReason(event.target.value),
        onKeyDown: (event: KeyEvent) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            moves.confirmBulk()
          }
        },
      }),
      h('div', { key: 'actions', className: 'mw-sheet-actions' },
        h('button', { type: 'button', className: 'mw-button', onClick: () => moves.closeBulkSheet() }, t('move.cancel')),
        h('button', {
          type: 'button',
          className: 'mw-button mw-button-primary',
          disabled: busy || bulk.reason.trim() === '',
          'aria-busy': busy ? 'true' : undefined,
          onClick: () => moves.confirmBulk(),
        }, sending ? t('bulk.sending', { n: bulk.taskIds.length }) : t('move.confirm'))),
    )
  } else {
    if (bulk.states.length === 0) {
      body.push(h('p', { key: 'none', className: 'mw-sheet-empty' }, t(allowed === undefined ? 'drop.read-only' : 'bulk.none')))
    } else {
      body.push(h('div', { key: 'targets', className: 'mw-sheet-targets', role: 'group', 'aria-label': t('move.targets') },
        ...bulk.states.map((state: RezoneTarget, index: number) => h('button', {
          key: state,
          type: 'button',
          className: 'mw-target',
          'data-mw-target': state,
          'data-mw-tone': LANE_TONES[laneOfState(state)],
          autoFocus: index === 0,
          disabled: busy,
          onClick: () => moves.chooseBulk(state),
        },
        h('span', { className: 'mw-chip-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'mw-target-state' }, t(`state.${state}`)),
        h('span', { className: 'mw-target-lane' }, t(laneOfState(state) === 'closed' ? 'move.leavesBoard' : `lane.${laneOfState(state)}`)),
        needsReason(allowed, state) ? h('span', { className: 'mw-target-note' }, t('move.needsReason')) : null))))
    }
    body.push(h('div', { key: 'actions', className: 'mw-sheet-actions' },
      h('button', { type: 'button', className: 'mw-button', autoFocus: bulk.states.length === 0, onClick: () => moves.closeBulkSheet() }, t('move.cancel'))))
  }
  return h('div', {
    className: 'mw-sheet',
    role: 'dialog',
    'aria-modal': 'false',
    'aria-labelledby': headingId,
    'data-mw-move-menu': bulk.chosen !== undefined ? 'bulk-reason' : 'bulk',
    'aria-busy': busy ? 'true' : undefined,
    'data-mw-apply': busy ? 'pending' : undefined,
    onKeyDown: (event: KeyEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation?.()
        moves.closeBulkSheet()
      }
    },
  },
  h('header', { className: 'mw-sheet-head' },
    h('span', { className: 'mw-sheet-kicker' }, glyph('move', 14), t('bulk.move', { n: bulk.taskIds.length })),
    h('h2', { className: 'mw-sheet-title', id: headingId }, t('bulk.title', { n: bulk.taskIds.length })),
    h('span', { className: 'mw-card-id' }, bulk.taskIds.join(', '))),
  ...body)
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
  const reason = refusalText(notice.code, t)
  return h('div', { className: 'mw-notice', role: 'alert', 'data-mw-refusal': notice.code, 'data-mw-tone': 'danger' },
    h('span', { className: 'mw-banner-icon' }, glyph('alert', 18)),
    h('div', null,
      h('div', { className: 'mw-banner-title' }, t(notice.code === 'partial' ? 'notice.partial' : 'notice.refused', { title: name })),
      h('div', { className: 'mw-banner-body' }, reason)),
    h('button', {
      type: 'button', className: 'mw-icon-button', 'aria-label': t('notice.dismiss'),
      onClick: (event: { readonly currentTarget: HTMLElement }) => {
        const dialog = event.currentTarget.closest<HTMLElement>('[data-mw-move-menu]')
        moves.dismiss()
        dialog?.querySelector<HTMLElement>('textarea:not(:disabled), [data-mw-target]:not(:disabled), .mw-sheet-actions button:not(:disabled)')?.focus()
      },
    }, glyph('close', 14)))
}

/** A refused or unconfirmed resolution: an alert with the server's code, until dismissed. */
function AttentionNoticeView(props: {
  readonly notice: AttentionNoticeState
  readonly snapshot: BoardSnapshot
  readonly attention: AttentionHandle
  readonly t: Translate
}): ReactElement {
  const { notice, snapshot, attention, t } = props
  const unknown = notice.kind === 'unknown'
  return h('div', {
    className: 'mw-notice mw-attention-notice',
    role: 'alert',
    'data-mw-attention-notice': notice.kind,
    'data-mw-refusal': notice.code,
    'data-mw-tone': 'danger',
  },
  h('span', { className: 'mw-banner-icon' }, glyph('alert', 18)),
  h('div', null,
    h('div', { className: 'mw-banner-title' }, unknown ? t('attention.unknown') : t('attention.refused', { title: nameOf(snapshot, notice.taskId) })),
    h('div', { className: 'mw-banner-body' }, unknown ? t('attention.unknown.body') : attentionRefusalText(notice.code, t))),
  h('button', {
    type: 'button', className: 'mw-icon-button', 'aria-label': t('notice.dismiss'),
    onClick: () => attention.dismiss(),
  }, glyph('close', 14)))
}

/**
 * The confirmation sheet in front of one published action (T08-F2 §7.2): the
 * action the inspector footer offered, the note an action marked
 * `noteRequired` cannot be sent without (D-04), and the refusal of its last
 * attempt. Escape closes it without resolving; Ctrl+Enter confirms.
 */
function AttentionDialogView(props: {
  readonly card: BoardCard
  readonly sheet: AttentionSheet
  readonly attention: AttentionHandle
  readonly t: Translate
}): ReactElement {
  const { card, sheet, attention, t } = props
  const capability = card.capabilities?.resolveAttention
  const headingId = `mw-attention-${card.taskId}`
  const noteId = `mw-attention-note-${card.taskId}`
  const title = card.title === '' ? card.taskId : card.title
  const sending = sheet.sending === true
  const blocked = sheet.noteRequired && sheet.note.trim() === ''
  return h('div', {
    className: 'mw-sheet mw-attention-dialog',
    role: 'dialog',
    'aria-modal': 'false',
    'aria-labelledby': headingId,
    'data-mw-attention-dialog': sheet.action,
    onKeyDown: (event: KeyEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation?.()
        attention.close()
      }
    },
  },
  h('header', { className: 'mw-sheet-head' },
    h('span', { className: 'mw-sheet-kicker' }, glyph('alert', 14), t('attention.actions.title')),
    h('h2', { className: 'mw-sheet-title', id: headingId }, title),
    h('span', { className: 'mw-card-id' }, `${card.taskId} · ${t(`state.${card.exactState}`)}`)),
  capability?.reason === undefined ? null : h('p', { className: 'mw-sheet-target' }, t(`attention.${capability.reason}`)),
  sheet.error === undefined
    ? null
    : h('p', { key: 'error', className: 'mw-sheet-error', role: 'alert', 'data-mw-refusal': sheet.error },
      glyph('alert', 14), attentionRefusalText(sheet.error, t)),
  h('label', { key: 'label', className: 'mw-sheet-label', htmlFor: noteId }, sheet.noteRequired ? t('attention.note.required') : t('attention.note')),
  h('textarea', {
    key: 'note',
    id: noteId,
    className: 'mw-reason',
    rows: 3,
    maxLength: 500,
    value: sheet.note,
    autoFocus: true,
    placeholder: t('attention.note'),
    onChange: (event: { readonly target: { readonly value: string } }) => attention.setNote(event.target.value),
    onKeyDown: (event: KeyEvent) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault()
        attention.confirm()
      }
    },
  }),
  h('div', { key: 'actions', className: 'mw-sheet-actions' },
    h('button', { type: 'button', className: 'mw-button', onClick: () => attention.close() }, t('attention.cancel')),
    h('button', {
      type: 'button',
      className: 'mw-button mw-button-primary',
      disabled: sending || blocked,
      'aria-busy': sending ? 'true' : undefined,
      onClick: () => attention.confirm(),
    }, sending ? t('attention.sending') : t(`attention.action.${sheet.action}`))))
}

/**
 * The card's pending decisions (T08-F2 §7.4): a **recording** surface over the
 * existing owner routes. It lists what the server says is open, answers with
 * the decision's own revision and the inbox's epoch, and shows the result as
 * recorded — it does not claim the answer reached a session (T08-C/D own that).
 */
function DecisionInbox(props: {
  readonly inbox: AttentionInbox | undefined
  readonly attention: AttentionHandle
  readonly t: Translate
}): ReactElement | null {
  const { inbox, attention, t } = props
  if (inbox === undefined) return null
  const sending = inbox.sending ?? []
  const result = inbox.result
  const resultWords = result === undefined
    ? ''
    : result.kind === 'recorded'
      ? t('attention.decision.recorded')
      : result.kind === 'unknown'
        ? `${t('attention.unknown')} ${t('attention.unknown.body')}`
        : attentionRefusalText(result.code ?? 'other', t)
  const body: ReactNode[] = []
  if (inbox.loading) body.push(h('p', { key: 'loading', className: 'mw-decisions-note' }, t('attention.decision.loading')))
  if (inbox.error !== undefined) {
    body.push(h('p', { key: 'error', className: 'mw-decisions-note', role: 'alert', 'data-mw-tone': 'danger' }, t('attention.decision.unavailable')))
  }
  if (!inbox.loading && inbox.error === undefined && inbox.decisions.length === 0) {
    body.push(h('p', { key: 'none', className: 'mw-decisions-note' }, t('attention.decision.none')))
  }
  for (const decision of inbox.decisions) {
    const held = inbox.drafts?.[decision.decisionId]
    const waitingOnReason = held !== undefined && held.choice !== undefined && decision.reasonRequired.includes(held.choice)
    const reasonId = `mw-decision-reason-${decision.decisionId}`
    body.push(h('div', { key: decision.decisionId, className: 'mw-decision', 'data-mw-decision': decision.decisionId },
      h('p', { className: 'mw-decision-question' },
        h('span', { className: 'mw-decision-label' }, t('attention.decision.question')), decision.question),
      h('div', { className: 'mw-decision-choices', role: 'group', 'aria-label': t('attention.decision.question') },
        ...decision.choices.map((choice: string) => h('button', {
          key: choice,
          type: 'button',
          className: 'mw-decision-choice',
          'data-mw-decision-answer': choice,
          'aria-pressed': held?.choice === choice ? 'true' : 'false',
          disabled: sending.includes(decision.decisionId),
          onClick: () => attention.chooseAnswer(decision, choice),
        }, choice))),
      waitingOnReason && held !== undefined && held.choice !== undefined
        ? h('div', { key: 'reason', className: 'mw-decision-reason' },
          h('label', { className: 'mw-sheet-label', htmlFor: reasonId }, t('attention.decision.reason')),
          h('textarea', {
            id: reasonId,
            className: 'mw-reason',
            rows: 2,
            maxLength: 2000,
            autoFocus: true,
            value: held.reason,
            onChange: (event: { readonly target: { readonly value: string } }) => attention.setAnswerReason(decision.decisionId, event.target.value),
            onKeyDown: (event: KeyEvent) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault()
                attention.submitAnswer(decision.decisionId)
              }
            },
          }),
          h('button', {
            type: 'button',
            className: 'mw-button mw-button-primary',
            disabled: held.reason.trim() === '' || sending.includes(decision.decisionId),
            onClick: () => attention.submitAnswer(decision.decisionId),
          }, t('attention.decision.answer')))
        : null))
  }
  if (result !== undefined) {
    body.push(h('p', {
      key: 'result',
      className: 'mw-decisions-result',
      role: result.kind === 'recorded' ? 'status' : 'alert',
      'data-mw-tone': result.kind === 'recorded' ? 'success' : 'danger',
      ...(result.kind === 'recorded' ? {} : { 'data-mw-refusal': result.code ?? 'other' }),
    }, resultWords))
  }
  return h('section', { className: 'mw-decisions', 'aria-label': t('attention.decision.title') },
    h('h3', { className: 'mw-decisions-title' }, glyph('inbox', 14), t('attention.decision.title')),
    ...body)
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
  readonly snapshot: BoardSnapshot
  readonly t: Translate
}): ReactElement {
  const { card, laneCards, context, t } = props
  const { moves, allowed } = context
  const sheet = context.interaction.sheet
  const headingId = `mw-sheet-${card.taskId}`
  const title = card.title === '' ? card.taskId : card.title
  const sending = sheet?.sending === true
  // P-28 apply-guard: while a move for this card is in flight (the moves store's
  // `pending`), every action of this sheet is disabled and the sheet announces
  // itself busy; the store restores the state after success or failure.
  const cardPending = context.interaction.pending.includes(card.taskId)
  const busy = sending || cardPending
  const body: ReactNode[] = []
  if (context.interaction.notice?.kind === 'refused') {
    body.push(h(Notice, { key: 'notice', notice: context.interaction.notice, snapshot: props.snapshot, moves, t }))
  }
  // A refusal of this sheet's move is shown here, where the typed reason still
  // is, instead of closing the sheet and losing it.
  if (sheet?.error !== undefined) {
    const code = sheet.error
    body.push(h('p', { key: 'error', className: 'mw-sheet-error', role: 'alert', 'data-mw-refusal': code },
      glyph('alert', 14),
      refusalText(code, t)))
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
          disabled: busy || sheet.reason.trim() === '',
          'aria-busy': sending ? 'true' : undefined,
          onClick: (event?: { readonly detail?: number }) => moves.confirm((event?.detail ?? 0) > 0),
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
          disabled: busy,
          onClick: (event?: { readonly detail?: number }) => moves.choose(state, (event?.detail ?? 0) > 0),
        },
        h('span', { className: 'mw-chip-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'mw-target-state' }, t(`state.${state}`)),
        h('span', { className: 'mw-target-lane' }, t(laneOfState(state) === 'closed' ? 'move.leavesBoard' : `lane.${laneOfState(state)}`)),
        needsReason(allowed, state) ? h('span', { className: 'mw-target-note' }, t('move.needsReason')) : null))))
    }
    if (sheet?.menu === true) {
      const up = stepPoint(laneCards, card, -1)
      const down = stepPoint(laneCards, card, 1)
      body.push(h('div', { key: 'order', className: 'mw-sheet-order', role: 'group', 'aria-label': t('move.order') },
        h('button', { type: 'button', className: 'mw-button', disabled: up === undefined || busy, 'aria-keyshortcuts': 'Alt+ArrowUp', onClick: (event?: { readonly detail?: number }) => moves.step(card, laneCards, -1, (event?.detail ?? 0) > 0) }, t('move.up')),
        h('button', { type: 'button', className: 'mw-button', disabled: down === undefined || busy, 'aria-keyshortcuts': 'Alt+ArrowDown', onClick: (event?: { readonly detail?: number }) => moves.step(card, laneCards, 1, (event?.detail ?? 0) > 0) }, t('move.down'))))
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
    'aria-busy': busy ? 'true' : undefined,
    'data-mw-apply': busy ? 'pending' : undefined,
    onKeyDown: (event: KeyEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation?.()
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

/**
 * The named capability-probe fail state (E-03 / plan §6D): the visible half of
 * the boot self-check. Never a silent empty board — the state name, the human
 * words and a real retry button, announced politely to assistive technology.
 */
function BoardFailState(props: {
  readonly state: BoardFailState
  readonly t: Translate
  readonly onRetry: () => void
}): ReactElement {
  const { state, t, onRetry } = props
  return h('div', {
    className: 'mw-state',
    'data-mw-tone': 'danger',
    'data-mw-fail-state': state,
    role: 'status',
    'aria-live': 'polite',
  },
  h('span', { className: 'mw-state-art' }, glyph('plug', 40)),
  h('h2', { className: 'mw-state-title' }, t(`boardFail.${state}.title`)),
  h('p', { className: 'mw-state-body' }, t(`boardFail.${state}.body`)),
  h('button', { type: 'button', className: 'mw-button', onClick: onRetry }, glyph('refresh', 14), t('banner.retry')))
}

/** Whole-board states that replace the lanes. */
function BoardState(props: {
  readonly kind: 'unavailable' | 'offline' | 'error' | 'empty'
  readonly t: Translate
  readonly onRetry?: () => void
}): ReactElement {
  const { kind, t, onRetry } = props
  const tone: LaneTone = kind === 'empty' ? 'success' : kind === 'offline' || kind === 'error' ? 'danger' : 'idle'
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
