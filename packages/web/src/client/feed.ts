/**
 * The board's data feed: one snapshot read plus one invalidation stream.
 *
 * Data, not view state. View state (focus lane, expanded card) belongs to the
 * slot store (D18, B-28); what the server said belongs here, in an external
 * store the components read through `useSyncExternalStore`. Keeping it out of
 * component state is what lets the panel unmount and remount — the layout
 * mounts the `main` occupant only while the board is selected — without a
 * blank flash or a second connection.
 *
 * The protocol is the server's (ADR-029, B-15): `GET …/v1/board/snapshot`
 * answers `{ ok, value }`; `GET …/v1/events` streams frames that carry only a
 * revision and a cursor. A frame whose cursor equals the held one changes
 * nothing; any other frame triggers exactly one refetch, coalesced with a read
 * already in flight.
 *
 * URLs are document-relative on purpose: the page is served with
 * `<base href="./">`, so a leading slash would escape a subpath deployment.
 * @module
 */

import type { BoardEventFrame, BoardSnapshot, EpochMs } from '@dsh-mywork/contracts'

/** Snapshot route, relative to the page base. */
export const SNAPSHOT_URL = 'api/mywork/v1/board/snapshot'

/** Event stream route, relative to the page base. */
export const EVENTS_URL = 'api/mywork/v1/events'

/** How long a snapshot read may take before it is abandoned. */
export const SNAPSHOT_TIMEOUT_MS = 15_000

/**
 * How long the stream stays open after the panel unmounts. The layout mounts
 * the board only while it is the selected panel, so switching away and back
 * within this window reuses the connection instead of reopening it.
 */
export const RELEASE_GRACE_MS = 30_000

/** How often relative ages ("3 min ago") are recomputed. */
export const CLOCK_TICK_MS = 30_000

/** Link state of the feed, shown in the header. */
export type FeedLink =
  /** No answer yet. */
  | 'connecting'
  /** Snapshot held and the stream is open. */
  | 'live'
  /** The stream dropped; the browser is retrying it. */
  | 'reconnecting'
  /** The controller did not answer the snapshot read at all. */
  | 'offline'

/** What the components read. Replaced, never mutated, on every change. */
export interface FeedState {
  /** Last snapshot the server returned, if any. */
  readonly snapshot?: BoardSnapshot
  /** Link state. */
  readonly link: FeedLink
  /** HTTP status of the last failed read, when it failed with one. */
  readonly failureStatus?: number
  /** Clock reading the ages are computed against. */
  readonly now: EpochMs
}

/** The slice of `EventSource` the feed uses. */
export interface EventStream {
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { readonly data: string }) => void) | null
  onerror: ((event: unknown) => void) | null
  close(): void
}

/** The browser facilities the feed needs, injectable for tests. */
export interface FeedEnvironment {
  readonly fetch: (url: string, init: { readonly cache: 'no-store'; readonly signal?: AbortSignal }) => Promise<{
    readonly ok: boolean
    readonly status: number
    json(): Promise<unknown>
  }>
  readonly openStream: (url: string) => EventStream
  readonly now: () => EpochMs
  readonly setInterval: (callback: () => void, ms: number) => unknown
  readonly clearInterval: (handle: unknown) => void
  readonly setTimeout: (callback: () => void, ms: number) => unknown
  readonly clearTimeout: (handle: unknown) => void
}

/** The feed's public face. */
export interface BoardFeed {
  /** Current state; stable identity until the next change. */
  getState(): FeedState
  /** Subscribe to changes; returns the unsubscribe. */
  subscribe(listener: () => void): () => void
  /** Read the snapshot now, coalescing with a read in flight. */
  refresh(): Promise<void>
  /** Start the stream and the first read. Idempotent. */
  start(): void
  /** Close the stream and stop the clock. Idempotent. */
  stop(): void
  /**
   * Keep the feed running for one mounted view; the returned release lets it
   * stop {@link RELEASE_GRACE_MS} after the last view is gone.
   */
  retain(): () => void
}

/** The browser's own facilities. */
export function browserEnvironment(): FeedEnvironment {
  return {
    fetch: (url, init) => globalThis.fetch(url, init),
    openStream: url => new EventSource(url) as unknown as EventStream,
    now: () => Date.now(),
    setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
    clearInterval: handle => globalThis.clearInterval(handle as number),
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: handle => globalThis.clearTimeout(handle as number),
  }
}

/**
 * Whether a parsed body is a usable snapshot envelope. Checks the fields the
 * panel branches on; anything else is treated as a failed read rather than
 * rendered half-understood.
 * @param body - the parsed JSON body.
 */
export function snapshotOf(body: unknown): BoardSnapshot | undefined {
  if (body === null || typeof body !== 'object') return undefined
  const envelope = body as { ok?: unknown; value?: unknown }
  if (envelope.ok !== true || envelope.value === null || typeof envelope.value !== 'object') return undefined
  const value = envelope.value as Partial<BoardSnapshot>
  if (typeof value.boardRevision !== 'number' || typeof value.cursor !== 'string') return undefined
  if (typeof value.panelState !== 'string' || !Array.isArray(value.zones)) return undefined
  return value as BoardSnapshot
}

/**
 * Parse one stream frame; `undefined` for anything that is not a frame.
 * @param data - the `data:` payload.
 */
export function frameOf(data: string): BoardEventFrame | undefined {
  try {
    const parsed = JSON.parse(data) as Partial<BoardEventFrame>
    if (typeof parsed.boardRevision !== 'number' || typeof parsed.cursor !== 'string') return undefined
    return parsed as BoardEventFrame
  } catch {
    return undefined
  }
}

/**
 * Create the feed. Nothing happens until {@link BoardFeed.start}.
 * @param env - browser facilities.
 */
export function createBoardFeed(env: FeedEnvironment): BoardFeed {
  let state: FeedState = Object.freeze({ link: 'connecting', now: env.now() })
  const listeners = new Set<() => void>()
  let inflight: Promise<void> | undefined
  let again = false
  let stream: EventStream | undefined
  let clock: unknown
  let running = false
  let holders = 0
  let grace: unknown

  const publish = (next: { readonly [K in keyof FeedState]?: FeedState[K] | undefined }): void => {
    // A key passed as `undefined` is cleared (`failureStatus` after a good read).
    const merged = Object.entries({ ...state, ...next }).filter(([, value]) => value !== undefined)
    state = Object.freeze(Object.fromEntries(merged)) as unknown as FeedState
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // One broken subscriber must not starve the others.
      }
    }
  }

  const read = async (): Promise<void> => {
    const abort = new AbortController()
    const timer = env.setTimeout(() => abort.abort(), SNAPSHOT_TIMEOUT_MS)
    try {
      const response = await env.fetch(SNAPSHOT_URL, { cache: 'no-store', signal: abort.signal })
      const snapshot = response.ok ? snapshotOf(await response.json()) : undefined
      if (snapshot === undefined) {
        publish({ link: state.snapshot === undefined ? 'offline' : state.link, failureStatus: response.status, now: env.now() })
        return
      }
      publish({ snapshot, link: stream === undefined ? state.link : 'live', failureStatus: undefined, now: env.now() })
    } catch {
      publish({ link: state.snapshot === undefined ? 'offline' : 'reconnecting', now: env.now() })
    } finally {
      env.clearTimeout(timer)
    }
  }

  const refresh = (): Promise<void> => {
    if (inflight !== undefined) {
      again = true
      return inflight
    }
    inflight = (async () => {
      do {
        again = false
        await read()
      } while (again && running)
    })().finally(() => {
      inflight = undefined
    })
    return inflight
  }

  const openStream = (): void => {
    const source = env.openStream(EVENTS_URL)
    stream = source
    source.onopen = () => {
      if (state.snapshot !== undefined) publish({ link: 'live' })
    }
    source.onmessage = event => {
      const frame = frameOf(event.data)
      if (frame === undefined) return
      // Same cursor: nothing moved, nothing to fetch (B-15).
      if (state.snapshot !== undefined && frame.cursor === state.snapshot.cursor) {
        if (state.link !== 'live') publish({ link: 'live' })
        return
      }
      void refresh()
    }
    source.onerror = () => {
      // EventSource reconnects by itself; the header says so meanwhile.
      if (state.link === 'live') publish({ link: 'reconnecting' })
    }
  }

  const feed: BoardFeed = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh,
    start() {
      if (running) return
      running = true
      openStream()
      clock = env.setInterval(() => publish({ now: env.now() }), CLOCK_TICK_MS)
      void refresh()
    },
    stop() {
      if (!running) return
      running = false
      stream?.close()
      stream = undefined
      env.clearInterval(clock)
      clock = undefined
    },
    retain() {
      holders += 1
      if (grace !== undefined) {
        env.clearTimeout(grace)
        grace = undefined
      }
      feed.start()
      let released = false
      return () => {
        if (released) return
        released = true
        holders -= 1
        if (holders > 0) return
        grace = env.setTimeout(() => {
          grace = undefined
          if (holders === 0) feed.stop()
        }, RELEASE_GRACE_MS)
      }
    },
  }
  return feed
}
