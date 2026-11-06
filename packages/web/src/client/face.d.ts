/**
 * Type face of the browser half of `@dsh-mywork/web`, shipped as
 * `lib/types/client/index.d.ts`.
 *
 * The implementation is `src/client/index.ts`, bundled into the classic script
 * `lib/client.js`. This face describes the plugin surface the page module
 * system reads from it, structurally: it imports no `@deepseek-ai/dsh-client-*`
 * package, because the browser supplies those as baseline modules and this
 * workspace installs none of them.
 * @module @dsh-mywork/web/client
 */

/** The slice of the client root context the browser half uses. */
export interface ClientContext {
  /** The slot service. */
  readonly slots: {
    inject(seat: string, callback: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  /** The locale service, when the page has one. */
  readonly locale?: {
    register(ns: string, dictionaries: Readonly<Record<string, unknown>>): () => void
    bind(ns: string): (key: string, params?: Readonly<Record<string, string | number>>) => string
  }
  /**
   * Optional service lookup (T10): the session chip reads the Host's
   * `uiWorkspace`/`sessions`/`workspaces` services through it when the page has
   * them. Never a hard dependency — the plugin mounts without the UI workspace.
   */
  get?(name: string): unknown
  /**
   * Run one effect for the lifetime of the plugin fiber.
   * @param callback - creates the effect's disposer.
   * @param label - optional diagnostic label.
   */
  effect(callback: () => (() => void) | void, label?: string): () => void
}

/** Whether the Host can prove one session link is openable (T10). */
export type SessionNavigationState = 'available' | 'loading' | 'archived' | 'unavailable' | 'unverified'

/** The guarded session navigation the board's session chip uses (T10). */
export interface SessionNavigation {
  /** Membership state for one session, read from the Host's own list. */
  state(sessionId: string): SessionNavigationState
  /** Open one session through the supported Host navigation; false when not proven openable. */
  open(sessionId: string): boolean
}

/** One artifact body as the on-demand evidence route returns it (T10). */
export interface EvidenceBody {
  /** Artifact the body belongs to. */
  readonly artifactId: string
  /** Task the body was read for. */
  readonly taskId: string
  /** Workspace the body was scoped to (T10, review fix F5). */
  readonly workspaceId: string
  /** The artifact's stored kind (a machine word). */
  readonly kind: string
  /** Stored media type. */
  readonly contentType: string
  /** Size of the stored bytes. */
  readonly size: number
  /** The body decoded as text by the server. */
  readonly text: string
}

/** The state of one artifact's on-demand body read (T10). */
export type EvidenceBodyState =
  | { readonly phase: 'loading' }
  | { readonly phase: 'loaded'; readonly body: EvidenceBody }
  | { readonly phase: 'refused'; readonly code: string }

/** The on-demand evidence bodies the inspector reads (T10). */
export interface EvidenceBodies {
  /** The current state of one artifact's body, or `undefined` before a read. */
  stateOf(artifactId: string): EvidenceBodyState | undefined
  /** Read one artifact's body for one card; a loaded body is never re-read. */
  load(taskId: string, workspaceId: string, artifactId: string): void
  /** Subscribe to body-state changes; returns the unsubscribe. */
  subscribe(listener: () => void): () => void
  /** A counter that moves on every change, for `useSyncExternalStore`. */
  version(): number
  /** Drop every body and listener. Idempotent. */
  stop(): void
}

/**
 * Create the guarded session navigation over the context's optional Host
 * services (T10). Absent services answer `unverified`; nothing is invented.
 * @param ctx - the client root context.
 */
export declare function createSessionNavigation(ctx: ClientContext): SessionNavigation

/** Cordis services this half waits for. */
export declare const inject: readonly string[]

/** Persistence key of the board's view state. */
export declare const VIEW_STORE_KEY: string

/**
 * Mount the browser half for one client row: sidebar row, board page,
 * stylesheet, dictionaries and the data feed, all owned by `ctx.effect`.
 * @param ctx - the client root context.
 */
export declare function apply(ctx: ClientContext): void
