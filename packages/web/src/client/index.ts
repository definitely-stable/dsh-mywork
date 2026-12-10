/**
 * The browser half of `@dsh-mywork/web`: the plugin face the page module
 * system calls.
 *
 * Built by `scripts/build-client.mjs` into `lib/client.js`, a classic script
 * whose first line is the `window.__ModuleLoader__.load({ id, factory })`
 * registration — the same envelope the platform's own client preset emits
 * (`packages/client/tsdown.client.ts`). Every specifier this module tree asks
 * for at runtime is a baseline page module (`react`,
 * `@deepseek-ai/dsh-client-store`); everything else is inlined, and the
 * contract imports are type-only and vanish.
 *
 * Everything the half creates is owned by `ctx.effect`, so unloading the
 * plugin removes the sidebar row, the page, the stylesheet, the dictionaries
 * and the stream (B-26).
 * @module
 */

import { defineStore } from '@deepseek-ai/dsh-client-store'
import { createBoardBootSelfCheck, type BoardBootSelfCheck, type BoardProbeOutcome } from '../index.ts'
import { browserEnvironment, createBoardFeed, createEvidenceBodies, type BoardFeed, type EvidenceBodies } from './feed.ts'
import { browserMovesEnvironment, createBoardMoves, type BoardMoves } from './moves.ts'
import { browserAttentionEnvironment, createAttention, type AttentionHandle } from './attention.ts'
import { DICTIONARIES, NS, staticTranslate, type Translate } from './locales.ts'
import { BOARD_CSS, STYLE_TAG_ID } from './styles.ts'
import {
  BoardGlyph,
  BoardPanel,
  createBoardUiStore,
  MYWORK_PANEL_ID,
  type BoardViewState,
  type SessionNavigation,
  type SessionNavigationState,
} from './view.ts'
import type { BoardLane } from './board/lanes.ts'

/** Cordis services the browser half waits for. */
export const inject = ['slots', 'locale']

/** Sidebar position: after the shell's own panels, next to other boards. */
export const PANEL_ORDER = 30

/** Persistence key of the view state (D18). */
export const VIEW_STORE_KEY = 'dsh-mywork.web.board-view'

/** The slice of the client root context this half uses. */
export interface ClientContext {
  readonly slots: {
    inject(seat: string, callback: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  readonly locale?: {
    register(ns: string, dictionaries: Readonly<Record<string, unknown>>): () => void
    bind(ns: string): (key: string, params?: Readonly<Record<string, string | number>>) => string
  }
  /**
   * Optional service lookup (T10, C3). Never a hard dependency: the session chip
   * reads `uiWorkspace`/`sessions`/`workspaces` through this when the page has
   * them, and answers "unverified" when it does not. The plugin mounts without
   * the UI workspace exactly as it mounted before the chip existed.
   */
  get?(name: string): unknown
  effect(callback: () => (() => void) | void, label?: string): () => void
}

/** Extract a deep-linked task id from `?task=` or `#task=` / `#?task=`, or `null` when absent. */
export function parseDeepLinkTaskId(search: string, hash: string): string | null {
  const read = (value: string | null): string | null => {
    const trimmed = value?.trim() ?? ''
    return trimmed === '' || trimmed.length > 128 ? null : trimmed
  }
  const fromQuery = read(new URLSearchParams(search.startsWith('?') ? search.slice(1) : search).get('task'))
  if (fromQuery !== null) return fromQuery
  const rawHash = hash.startsWith('#') ? hash.slice(1) : hash
  const hashQuery = rawHash.startsWith('?') ? rawHash.slice(1) : rawHash
  return read(new URLSearchParams(hashQuery).get('task'))
}

/**
 * The view-state handle. Created per `apply`, never at module level: a
 * module-level handle would be a singleton disguised as module-cache identity
 * across plugin reloads.
 * @param initialCardId - card expanded on initial mount (from a URL deep link).
 * @returns the store handle the page is seated with.
 */
export function createBoardViewStore(initialCardId: string | null = null) {
  return defineStore({
    init: (): BoardViewState => ({ focusLane: null, expandedCardId: initialCardId }),
    // A URL deep link owns the initial selection. A deep-link-specific key keeps
    // a previous board focus (or a previous deep link) from replacing the card the
    // operator asked for, while lane/card choices in this session still persist.
    persist: initialCardId === null ? VIEW_STORE_KEY : `${VIEW_STORE_KEY}:deeplink:${initialCardId}`,
    actions: {
      focusLane: (draft: { focusLane: BoardLane | null }, lane: BoardLane | null) => {
        draft.focusLane = lane
      },
      toggleCard: (draft: { expandedCardId: string | null }, cardId: string) => {
        draft.expandedCardId = draft.expandedCardId === cardId ? null : cardId
      },
      selectCard: (draft: { expandedCardId: string | null }, cardId: string | null) => {
        draft.expandedCardId = cardId
      },
    },
  })
}

/**
 * The translate function: the platform's, bound to this namespace, when the
 * page has a locale service; otherwise the document language's dictionary.
 * @param ctx - the client root context.
 */
function translateFor(ctx: ClientContext): Translate {
  const fallback = staticTranslate(typeof document === 'undefined' ? 'en' : document.documentElement.lang)
  if (ctx.locale === undefined) return fallback
  let bound: ReturnType<NonNullable<ClientContext['locale']>['bind']>
  try {
    bound = ctx.locale.bind(NS)
  } catch {
    return fallback
  }
  return (key, params) => {
    // The service fills `{name}` itself; a key it could not resolve comes back
    // as the key, and then the panel's own dictionary answers.
    const text = bound(key, params)
    return text === key || text === `${NS}.${key}` ? fallback(key, params) : text
  }
}

/**
 * The Host session list face this page reads, structurally (T10, C3).
 *
 * The page module table installs the platform's own client services; this
 * plugin names the smallest face it uses instead of importing them, so it keeps
 * mounting where they are absent.
 */
interface HostSessionsFace {
  readonly list: { getSnapshot(): unknown }
}

/** The Host workspace list face: archive state and error state. */
interface HostWorkspacesFace {
  readonly list: { getSnapshot(): unknown }
}

/** The Host's supported session navigation. */
interface HostUiWorkspaceFace {
  openSession(target: string): void
}

/** The shape the page reads from `sessions.list.getSnapshot()`. */
interface HostSessionListSnapshot {
  readonly phase?: unknown
  readonly ids?: unknown
}

/** The shape the page reads from `workspaces.list.getSnapshot()`. */
interface HostWorkspaceListSnapshot {
  readonly phase?: unknown
  readonly state?: unknown
  readonly archivedSessionIds?: unknown
}

/**
 * Create the guarded session navigation (T10, C3).
 *
 * The chip may open a session only when the Host's **own list** proves it is a
 * member and not archived — the same rule the platform's task UI follows
 * (`sessionLinkState`). Every service is resolved through the optional
 * `ctx.get`, per call, so a service mounted after this plugin is still found and
 * a page without the UI workspace still mounts (the chip is then disabled as
 * `unverified`). No session URL is ever built here: the only navigation is the
 * supported `uiWorkspace.openSession`, and a Host that throws for an unknown
 * session is caught and reported as "not opened".
 * @param ctx - the client root context.
 */
export function createSessionNavigation(ctx: ClientContext): SessionNavigation {
  const serviceOf = <T>(name: string): T | undefined => {
    const get = ctx.get
    if (typeof get !== 'function') return undefined
    let value: unknown
    try {
      value = get.call(ctx, name)
    } catch {
      return undefined
    }
    return value === null || value === undefined ? undefined : value as T
  }
  const stateOf = (sessionId: string): SessionNavigationState => {
    if (typeof sessionId !== 'string' || sessionId === '') return 'unavailable'
    const sessions = serviceOf<HostSessionsFace>('sessions')
    const workspaces = serviceOf<HostWorkspacesFace>('workspaces')
    if (sessions === undefined || workspaces === undefined) return 'unverified'
    let sessionList: HostSessionListSnapshot
    let workspaceList: HostWorkspaceListSnapshot
    try {
      const sessionSnapshot: unknown = sessions.list.getSnapshot()
      const workspaceSnapshot: unknown = workspaces.list.getSnapshot()
      if (sessionSnapshot === null || typeof sessionSnapshot !== 'object') return 'unverified'
      if (workspaceSnapshot === null || typeof workspaceSnapshot !== 'object') return 'unverified'
      sessionList = sessionSnapshot as HostSessionListSnapshot
      workspaceList = workspaceSnapshot as HostWorkspaceListSnapshot
    } catch {
      return 'unverified'
    }
    if (sessionList.phase === 'pending' || workspaceList.phase === 'pending') return 'loading'
    // A workspace projection that failed cannot prove archive state; the platform's
    // own task UI answers `unavailable` there, and this page does the same.
    if (workspaceList.state === 'error') return 'unavailable'
    const archived = Array.isArray(workspaceList.archivedSessionIds) ? workspaceList.archivedSessionIds : []
    if (archived.includes(sessionId)) return 'archived'
    const ids = Array.isArray(sessionList.ids) ? sessionList.ids : []
    return ids.includes(sessionId) ? 'available' : 'unavailable'
  }
  return Object.freeze({
    state: stateOf,
    open(sessionId: string): boolean {
      if (stateOf(sessionId) !== 'available') return false
      const ui = serviceOf<HostUiWorkspaceFace>('uiWorkspace')
      if (ui === undefined || typeof ui.openSession !== 'function') return false
      try {
        ui.openSession(sessionId)
        return true
      } catch {
        // The Host refuses an unknown session; the chip already said so.
        return false
      }
    },
  })
}

/**
 * Inject the stylesheet once per page; remove it when its last owner disposes.
 *
 * The owner count lives on the tag itself, because a plugin reload evaluates a
 * fresh copy of this module: if the new copy applies before the old one
 * disposes, a plain "remove on dispose" would leave the new board unstyled.
 * The text is refreshed on every apply, so a reload also ships its new CSS.
 * @returns the disposer.
 */
function mountStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  let tag = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${STYLE_TAG_ID}"]`)
  if (tag === null) {
    tag = document.createElement('style')
    tag.dataset['plugin'] = '@dsh-mywork/web'
    tag.dataset['pluginCss'] = STYLE_TAG_ID
    document.head.appendChild(tag)
  }
  tag.textContent = BOARD_CSS
  const owned = tag
  owned.dataset['owners'] = String(Number(owned.dataset['owners'] ?? '0') + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = Number(owned.dataset['owners'] ?? '1') - 1
    if (left <= 0) owned.remove()
    else owned.dataset['owners'] = String(left)
  }
}

/**
 * Probe the board's own snapshot route once, for the boot self-check.
 *
 * A 2xx answer means the MyWork route handled the request (the connection fence
 * answers generic 401/403 before it), so only that answer may render an empty
 * board as "no tasks". Everything else becomes a named fail state.
 * @returns the probe outcome in the fail-state contract's vocabulary.
 */
async function probeBoardSnapshot (): Promise<BoardProbeOutcome> {
  try {
    const response = await fetch('/api/mywork/v1/board/snapshot', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
    })
    return { status: response.status }
  } catch (error) {
    return { error }
  }
}

/**
 * Mount the browser half for one client row.
 *
 * Both registrations wait for their seats with `ctx.slots.inject`, so load
 * order against the shell does not matter and a shell that never declares a
 * seat leaves the board absent instead of failing boot.
 * @param ctx - the client root context (services: slots, locale).
 */
export function apply(ctx: ClientContext): void {
  const feed = createBoardFeed(browserEnvironment())
  // E-03 / plan §6D: one capability probe at mount, so a missing or refusing
  // host half becomes an operator-visible fail state instead of an empty board.
  const selfCheck = createBoardBootSelfCheck(probeBoardSnapshot, state => {
    if (state !== undefined) console.error(`[dsh-mywork] board boot self-check: ${state}`)
  })
  ctx.effect(() => {
    selfCheck.start()
    return () => selfCheck.stop()
  }, 'mywork: boot self-check')
  mountBoard(
    ctx,
    feed,
    createBoardMoves(feed, browserMovesEnvironment()),
    createAttention(feed, browserAttentionEnvironment()),
    createSessionNavigation(ctx),
    createEvidenceBodies(browserEnvironment()),
    selfCheck,
  )
}

/**
 * Everything {@link apply} does, over a given feed. Separate so a test can
 * drive the real registrations with a feed it controls; `apply` itself takes
 * no second parameter because Cordis passes the row config there.
 * @param ctx - the client root context.
 * @param feed - the data feed the page reads.
 * @param moves - the moves the page sends; default: over `feed`, with the browser's facilities.
 * @param attention - the resolve-attention commands; default: over `feed`, with the browser's facilities.
 * @param sessions - the guarded session navigation; default: over this context's Host services.
 * @param evidenceBodies - the on-demand evidence bodies; default: over the browser's facilities.
 * @param bootSelfCheck - the E-03 capability self-check the panel renders when it fails; absent in tests.
 */
export function mountBoard(
  ctx: ClientContext,
  feed: BoardFeed,
  moves: BoardMoves = createBoardMoves(feed, browserMovesEnvironment()),
  attention: AttentionHandle = createAttention(feed, browserAttentionEnvironment()),
  sessions: SessionNavigation = createSessionNavigation(ctx),
  evidenceBodies: EvidenceBodies = createEvidenceBodies(browserEnvironment()),
  bootSelfCheck?: BoardBootSelfCheck,
): void {
  const initialCardId = typeof window === 'undefined' || window.location === undefined
    ? null
    : parseDeepLinkTaskId(window.location.search ?? '', window.location.hash ?? '')
  // D-31-4: the feed asks the graph where a deep-linked task stands when the
  // snapshot does not carry it; the notice then says "archived" only on a graph
  // answer, never on a missing card. A test feed without the watcher stays valid.
  if (typeof feed.watchTask === 'function') feed.watchTask(initialCardId)
  const viewStore = createBoardViewStore(initialCardId)
  const ui = createBoardUiStore()

  ctx.effect(mountStyles, 'mywork: stylesheet')
  if (ctx.locale !== undefined) {
    const locale = ctx.locale
    ctx.effect(() => {
      try {
        return locale.register(NS, DICTIONARIES)
      } catch {
        return () => {}
      }
    }, 'mywork: dictionaries')
  }
  const t = translateFor(ctx)

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: MYWORK_PANEL_ID,
    order: PANEL_ORDER,
    // Resolved by the shell on every locale change.
    label: () => t('entry.label'),
  }, BoardGlyph)), 'mywork: sidebar row')

  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: MYWORK_PANEL_ID,
    store: viewStore,
    inject: () => ({ feed, moves, attention, sessions, evidenceBodies, bootSelfCheck, ui, t }),
  }, BoardPanel)), 'mywork: board page')

  ctx.effect(() => () => {
    evidenceBodies.stop()
    attention.stop()
    moves.stop()
    feed.stop()
  }, 'mywork: feed')
}
