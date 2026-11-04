/**
 * Structural declarations of the baseline page modules the browser half asks
 * for.
 *
 * This workspace installs none of them: the page module system supplies
 * `react` and `@deepseek-ai/dsh-client-store` at runtime as `PLATFORM_MODULES`
 * rows (`packages/client/web/src/platform.ts` in the platform). The slice
 * declared here is exactly what the half calls, so a call outside it is a
 * compile error rather than a guess about a version the page may not carry.
 * @module
 */

declare module 'react' {
  /** Anything a component may return or nest. */
  export type ReactNode = ReactElement | string | number | boolean | null | undefined | readonly ReactNode[]

  /** An element as `createElement` builds it. */
  export interface ReactElement {
    readonly type: unknown
    readonly props: Record<string, unknown>
    readonly key: string | null
  }

  /** A function component. */
  export type ComponentType<P> = (props: P) => ReactNode

  /** A mutable ref box. */
  export interface MutableRefObject<T> {
    current: T
  }

  export function createElement(type: unknown, props?: Record<string, unknown> | null, ...children: ReactNode[]): ReactElement
  export const Fragment: unknown
  export function useSyncExternalStore<T>(subscribe: (onChange: () => void) => () => void, getSnapshot: () => T): T
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  export function useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  export function useRef<T>(initial: T): MutableRefObject<T>
  export function useState<T>(initial: T): [T, (value: T) => void]
  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T
}

declare module '@deepseek-ai/dsh-client-store' {
  /** The draft an action mutates. */
  export type Draft<S> = { -readonly [K in keyof S]: S[K] }

  /** A store declaration as the slot seat consumes it. */
  export interface StoreSpec<S, A extends Record<string, (draft: Draft<S>, ...params: never[]) => void>> {
    readonly init: () => S
    readonly persist?: string
    readonly actions: A
  }

  /** The handle `defineStore` returns; the seat creates one instance per scope. */
  export interface StoreHandle<S> {
    readonly spec: { readonly init: () => S; readonly persist?: string }
  }

  export function defineStore<S, A extends Record<string, (draft: Draft<S>, ...params: never[]) => void>>(
    spec: StoreSpec<S, A>,
  ): StoreHandle<S>
}
