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
   * Run one effect for the lifetime of the plugin fiber.
   * @param callback - creates the effect's disposer.
   * @param label - optional diagnostic label.
   */
  effect(callback: () => (() => void) | void, label?: string): () => void
}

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
