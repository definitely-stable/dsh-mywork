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
import { browserEnvironment, createBoardFeed, type BoardFeed } from './feed.ts'
import { browserMovesEnvironment, createBoardMoves, type BoardMoves } from './moves.ts'
import { browserAttentionEnvironment, createAttention, type AttentionHandle } from './attention.ts'
import { DICTIONARIES, NS, staticTranslate, type Translate } from './locales.ts'
import { BOARD_CSS, STYLE_TAG_ID } from './styles.ts'
import { BoardGlyph, BoardPanel, MYWORK_PANEL_ID, type BoardViewState } from './view.ts'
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
  effect(callback: () => (() => void) | void, label?: string): () => void
}

/**
 * The view-state handle. Created per `apply`, never at module level: a
 * module-level handle would be a singleton disguised as module-cache identity
 * across plugin reloads.
 * @returns the store handle the page is seated with.
 */
export function createBoardViewStore() {
  return defineStore({
    init: (): BoardViewState => ({ focusLane: null, expandedCardId: null }),
    persist: VIEW_STORE_KEY,
    actions: {
      focusLane: (draft: { focusLane: BoardLane | null }, lane: BoardLane | null) => {
        draft.focusLane = lane
      },
      toggleCard: (draft: { expandedCardId: string | null }, cardId: string) => {
        draft.expandedCardId = draft.expandedCardId === cardId ? null : cardId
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
 * Mount the browser half for one client row.
 *
 * Both registrations wait for their seats with `ctx.slots.inject`, so load
 * order against the shell does not matter and a shell that never declares a
 * seat leaves the board absent instead of failing boot.
 * @param ctx - the client root context (services: slots, locale).
 */
export function apply(ctx: ClientContext): void {
  const feed = createBoardFeed(browserEnvironment())
  mountBoard(
    ctx,
    feed,
    createBoardMoves(feed, browserMovesEnvironment()),
    createAttention(feed, browserAttentionEnvironment()),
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
 */
export function mountBoard(
  ctx: ClientContext,
  feed: BoardFeed,
  moves: BoardMoves = createBoardMoves(feed, browserMovesEnvironment()),
  attention: AttentionHandle = createAttention(feed, browserAttentionEnvironment()),
): void {
  const viewStore = createBoardViewStore()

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
    inject: () => ({ feed, moves, attention, t }),
  }, BoardPanel)), 'mywork: board page')

  ctx.effect(() => () => {
    attention.stop()
    moves.stop()
    feed.stop()
  }, 'mywork: feed')
}
