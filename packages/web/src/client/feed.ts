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
 * Evidence bodies are the one thing the snapshot does not carry (T10): a card
 * names the artifacts its review package recorded, and this module reads one
 * body at a time from the bounded, authenticated evidence route on demand. The
 * read is per artifact, bounded in memory, and never retried in a loop.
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

/** Deep-linked task availability route, relative to the page base (D-31-4). */
export const TASK_AVAILABILITY_URL = 'api/mywork/v1/board/task'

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
  /**
   * Where the task named by the URL stands, when the page was opened with a
   * deep link (D-31-4). `archived` is a graph answer, never a UI guess.
   */
  readonly deepLink?: BoardDeepLink
  /** Link state. */
  readonly link: FeedLink
  /** HTTP status of the last failed read, when it failed with one. */
  readonly failureStatus?: number
  /** Recovery attempts made since the link left `live` (P-28: visible reconnect hint). */
  readonly reconnectAttempts: number
  /** Clock reading of the most recent recovery attempt, when there was one. */
  readonly lastAttemptAt?: EpochMs
  /**
   * True when the last read failed with a permanent HTTP status (4xx): the
   * reader will not recover by retrying, so the panel names a terminal error and
   * no recovery attempt is scheduled.
   */
  readonly terminal?: boolean
  /** Clock reading the ages are computed against. */
  readonly now: EpochMs
}

/** The graph's answer for one deep-linked task. */
export interface BoardDeepLink {
  readonly taskId: string
  readonly state: 'present' | 'archived' | 'absent' | 'unknown'
  readonly reason?: string
  readonly source?: 'snapshot' | 'graph' | 'none'
}

/** `EventSource.CLOSED`: the browser gave up and will not reconnect by itself. */
export const STREAM_CLOSED = 2

/** First delay before reopening a stream the browser closed for good, or re-reading a failed snapshot. */
export const RETRY_BASE_MS = 2000

/** Longest such delay; the backoff doubles up to it. */
export const RETRY_MAX_MS = 30_000

/** The slice of `EventSource` the feed uses. */
export interface EventStream {
  /** `0` connecting, `1` open, `2` closed for good (the HTML living standard). */
  readonly readyState: number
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
  /**
   * Watch one deep-linked task; the next read resolves its availability through
   * the read-only task route. `null` stops watching.
   * @param taskId - the task the URL names, or null.
   */
  watchTask(taskId: string | null): void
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

/** Parse the task-availability envelope; `undefined` for anything else. */
export function deepLinkOf(body: unknown): BoardDeepLink | undefined {
  if (body === null || typeof body !== 'object') return undefined
  const envelope = body as { ok?: unknown; value?: unknown }
  if (envelope.ok !== true || envelope.value === null || typeof envelope.value !== 'object') return undefined
  const value = envelope.value as Partial<BoardDeepLink>
  if (typeof value.taskId !== 'string' || value.taskId === '') return undefined
  if (value.state !== 'present' && value.state !== 'archived' && value.state !== 'absent' && value.state !== 'unknown') return undefined
  return value as BoardDeepLink
}

/**
 * Create the feed. Nothing happens until {@link BoardFeed.start}.
 * @param env - browser facilities.
 */
export function createBoardFeed(env: FeedEnvironment): BoardFeed {
  let state: FeedState = Object.freeze({ link: 'connecting', reconnectAttempts: 0, now: env.now() })
  const listeners = new Set<() => void>()
  let inflight: Promise<void> | undefined
  let again = false
  let stream: EventStream | undefined
  let clock: unknown
  let running = false
  let holders = 0
  let grace: unknown
  /** True between the stream's `open` and its next `error`: the only source of "live". */
  let streamOpen = false
  /** Pending reopen of a closed stream, or re-read of a failed snapshot. */
  let retry: unknown
  let backoff = RETRY_BASE_MS
  /** The deep-linked task this page watches, if any. */
  let requestedTaskId: string | null = null

  /** Read the graph's answer for one deep-linked task; never throws. */
  const readDeepLink = async (taskId: string, snapshot: BoardSnapshot): Promise<BoardDeepLink> => {
    if (snapshot.zones.some(zone => zone.cards.some(card => card.taskId === taskId))) {
      return Object.freeze({ taskId, state: 'present' as const })
    }
    const abort = new AbortController()
    const timer = env.setTimeout(() => abort.abort(), SNAPSHOT_TIMEOUT_MS)
    try {
      const response = await env.fetch(`${TASK_AVAILABILITY_URL}?taskId=${encodeURIComponent(taskId)}`, {
        cache: 'no-store',
        signal: abort.signal,
      })
      const answer = response.ok ? deepLinkOf(await response.json()) : undefined
      return answer ?? Object.freeze({ taskId, state: 'unknown' as const, reason: `http-${response.status}` })
    } catch {
      return Object.freeze({ taskId, state: 'unknown' as const, reason: 'offline' })
    } finally {
      env.clearTimeout(timer)
    }
  }

  /** The link a successful read leaves, judged by the stream rather than by the read. */
  const linkAfterRead = (): FeedLink => (streamOpen ? 'live' : state.snapshot === undefined ? 'connecting' : 'reconnecting')

  /**
   * Schedule one recovery attempt with exponential backoff. A stream the
   * browser closed for good (a 401/403/404 or a non-event-stream answer — say,
   * while the controller reloads and the path is not registered yet) is never
   * reopened by the browser itself, and a failed first read would otherwise wait
   * for the manual Retry.
   */
  const scheduleRetry = (): void => {
    if (!running || retry !== undefined) return
    const delay = backoff
    backoff = Math.min(RETRY_MAX_MS, backoff * 2)
    retry = env.setTimeout(() => {
      retry = undefined
      if (!running) return
      const now = env.now()
      publish({ reconnectAttempts: state.reconnectAttempts + 1, lastAttemptAt: now, now })
      if (stream === undefined || stream.readyState === STREAM_CLOSED) {
        stream?.close()
        openStream()
      }
      void refresh()
    }, delay)
  }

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
        const permanent = response.status >= 400 && response.status < 500
        publish({
          link: state.snapshot === undefined ? 'offline' : state.link,
          failureStatus: response.status,
          terminal: permanent ? true : undefined,
          now: env.now(),
        })
        if (!permanent) scheduleRetry()
        return
      }
      backoff = RETRY_BASE_MS
      const watchedTaskId = requestedTaskId
      const deepLink = watchedTaskId === null ? undefined : await readDeepLink(watchedTaskId, snapshot)
      // If the URL selection changed while the read was in flight, publish the
      // snapshot without claiming an answer for the old card (or restore the
      // clear when the selection became null).
      const publishedDeepLink = requestedTaskId === watchedTaskId ? deepLink : undefined
      publish({
        snapshot,
        deepLink: publishedDeepLink,
        link: linkAfterRead(),
        failureStatus: undefined,
        reconnectAttempts: 0,
        lastAttemptAt: undefined,
        terminal: undefined,
        now: env.now(),
      })
    } catch {
      publish({
        link: state.snapshot === undefined ? 'offline' : 'reconnecting',
        terminal: undefined,
        now: env.now(),
      })
      scheduleRetry()
    } finally {
      env.clearTimeout(timer)
    }
  }

  const refresh = (): Promise<void> => {
    if (inflight !== undefined) {
      // `again` can be set after the current loop has already passed its
      // condition (the caller saw a resolved read but the promise's finally has
      // not cleared `inflight` yet). Chain one explicit follow-up so a
      // watchTask(null)/new-task request is never lost in that window.
      again = true
      return inflight.then(() => {
        if (!running || !again) return
        again = false
        return refresh()
      })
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

  function openStream(): void {
    const source = env.openStream(EVENTS_URL)
    stream = source
    source.onopen = () => {
      if (stream !== source) return
      streamOpen = true
      if (state.snapshot !== undefined && state.failureStatus === undefined) publish({ link: 'live' })
      // Reconnect may follow a slow-reader disconnect without a final invalidate.
      void refresh()
    }
    source.onmessage = event => {
      if (stream !== source) return
      // A message only ever arrives on an open connection.
      streamOpen = true
      const frame = frameOf(event.data)
      if (frame === undefined) return
      // Same cursor: nothing moved, nothing to fetch (B-15).
      if (state.snapshot !== undefined && frame.cursor === state.snapshot.cursor) {
        if (state.link !== 'live' && streamOpen) publish({ link: 'live' })
        return
      }
      void refresh()
    }
    source.onerror = () => {
      if (stream !== source) return
      streamOpen = false
      if (state.link === 'live') publish({ link: 'reconnecting' })
      // A transient drop is retried by the browser; a closed stream is ours to reopen.
      if (source.readyState === STREAM_CLOSED) scheduleRetry()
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
    watchTask(taskId) {
      const next = taskId === null || taskId.trim() === '' ? null : taskId
      if (next === requestedTaskId) return
      requestedTaskId = next
      if (next === null) publish({ deepLink: undefined })
      if (running) void refresh()
    },
    start() {
      if (running) return
      running = true
      publish({ link: 'connecting', reconnectAttempts: 0, lastAttemptAt: undefined, terminal: undefined })
      openStream()
      clock = env.setInterval(() => publish({ now: env.now() }), CLOCK_TICK_MS)
      void refresh()
    },
    stop() {
      if (!running) return
      running = false
      stream?.close()
      stream = undefined
      streamOpen = false
      env.clearInterval(clock)
      clock = undefined
      if (retry !== undefined) env.clearTimeout(retry)
      retry = undefined
      backoff = RETRY_BASE_MS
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

/** On-demand evidence body route, relative to the page base (T10). */
export const EVIDENCE_URL = 'api/mywork/v1/board/evidence'

/** How long one evidence body read may take before it is abandoned. */
export const EVIDENCE_TIMEOUT_MS = 10_000

/** Most evidence bodies one page keeps in memory; the oldest are dropped past it. */
export const EVIDENCE_BODIES_MAX = 32

/** One artifact body as the evidence route returns it. */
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

/** The state of one artifact's body read. */
export type EvidenceBodyState =
  /** The read is in flight. */
  | { readonly phase: 'loading' }
  /** The body was served. */
  | { readonly phase: 'loaded'; readonly body: EvidenceBody }
  /** The server refused the read with a stable code, or the read failed. */
  | { readonly phase: 'refused'; readonly code: string }

/** The on-demand evidence bodies the inspector reads. */
export interface EvidenceBodies {
  /** The current state of one artifact's body, or `undefined` before a read. */
  stateOf(artifactId: string): EvidenceBodyState | undefined
  /**
   * Read one artifact's body for one card; a loaded body is never re-read.
   * The workspace is part of the request because the evidence store is shared per
   * DSH home (T10, review fix F5).
   */
  load(taskId: string, workspaceId: string, artifactId: string): void
  /** Subscribe to body-state changes; returns the unsubscribe. */
  subscribe(listener: () => void): () => void
  /** A counter that moves on every change, so a component can read this store as an external snapshot. */
  version(): number
  /** Drop every body and listener. Idempotent. */
  stop(): void
}

/**
 * Create the on-demand evidence body store.
 *
 * One body per artifact, one read per artifact: a second request while the first
 * is in flight is ignored, and a served body stays. A refusal is kept too, so the
 * inspector can show the server's code instead of retrying a body that will not
 * arrive. Memory is bounded by {@link EVIDENCE_BODIES_MAX}; bodies are text and
 * the server already bounds each one.
 * @param env - browser facilities.
 */
export function createEvidenceBodies(env: FeedEnvironment): EvidenceBodies {
  const states = new Map<string, EvidenceBodyState>()
  const inflight = new Set<string>()
  const listeners = new Set<() => void>()
  let stopped = false
  let version = 0
  const publish = (): void => {
    version += 1
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // One broken subscriber must not starve the others.
      }
    }
  }
  /** Drop the oldest entries past the memory bound, never the body just read. */
  const trim = (keep: string): void => {
    if (states.size <= EVIDENCE_BODIES_MAX) return
    for (const key of states.keys()) {
      if (states.size <= EVIDENCE_BODIES_MAX) break
      if (key !== keep) states.delete(key)
    }
  }
  const load = (taskId: string, workspaceId: string, artifactId: string): void => {
    if (stopped || inflight.has(artifactId) || states.get(artifactId)?.phase === 'loaded') return
    inflight.add(artifactId)
    states.set(artifactId, Object.freeze({ phase: 'loading' }))
    publish()
    const abort = new AbortController()
    const timer = env.setTimeout(() => abort.abort(), EVIDENCE_TIMEOUT_MS)
    // The workspace is part of the scope (review fix F5): the server refuses an
    // artifact whose stored workspace is not the card's.
    const url = `${EVIDENCE_URL}?workspaceId=${encodeURIComponent(workspaceId)}`
      + `&taskId=${encodeURIComponent(taskId)}&artifactId=${encodeURIComponent(artifactId)}`
    void (async () => {
      let next: EvidenceBodyState
      try {
        const response = await env.fetch(url, { cache: 'no-store', signal: abort.signal })
        const parsed: unknown = response.ok ? await response.json() : undefined
        const envelope = parsed !== null && typeof parsed === 'object'
          ? parsed as { readonly ok?: unknown; readonly value?: unknown; readonly error?: { readonly code?: unknown } }
          : undefined
        const value = envelope?.ok === true ? envelope.value : undefined
        const body = value !== null && typeof value === 'object' ? value as Partial<EvidenceBody> : undefined
        if (body !== undefined && typeof body.text === 'string' && typeof body.artifactId === 'string') {
          next = Object.freeze({ phase: 'loaded', body: Object.freeze(body as EvidenceBody) })
        } else {
          const code = typeof envelope?.error?.code === 'string' ? envelope.error.code : `http-${response.status}`
          next = Object.freeze({ phase: 'refused', code })
        }
      } catch {
        next = Object.freeze({ phase: 'refused', code: 'offline' })
      } finally {
        env.clearTimeout(timer)
      }
      inflight.delete(artifactId)
      if (stopped) return
      states.set(artifactId, next)
      trim(artifactId)
      publish()
    })()
  }
  return Object.freeze({
    stateOf: (artifactId: string): EvidenceBodyState | undefined => states.get(artifactId),
    load,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    version: (): number => version,
    stop(): void {
      if (stopped) return
      stopped = true
      listeners.clear()
      states.clear()
      inflight.clear()
    },
  })
}
