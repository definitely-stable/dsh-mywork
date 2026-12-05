/**
 * The live read-only board service (architecture §8, §12; ADR018, ADR029; B-13,
 * B-15, B-16).
 *
 * The board is a **projection**, never an authority: this service reads the Task
 * Graph, hands the tasks to the pure projector in `@dsh-mywork/core`, and keeps
 * the one piece of memory the projector needs — the revisions it last issued.
 * With a MyWork store (B-12) that memory lives in `board_revision`, together with
 * the order a person gave the cards (`board_placement`), so a restart that
 * projects the same content keeps the same revisions and cursor. Without one it
 * lives in this process, and a restart restarts the counters under a new epoch.
 * It never writes a task, and losing its tables loses no work.
 *
 * Three rules shape everything below:
 *
 * - **A failed read is never an empty board.** A graph that cannot be read says
 *   nothing about how many tasks exist, so the panel is `degraded`, carries the
 *   time of the last good snapshot, and keeps showing the last good cards. "No
 *   task graph registered" is `unavailable`, a third thing again (B-16).
 * - **A read never moves a revision.** Polling re-reads the graph, but the
 *   projector moves `boardRevision` only when the projected content changed, and
 *   the stream notifies only on that change — so an idle board costs no refetch.
 * - **Frames carry no cards.** A frame is an invalidation: revision, cursor,
 *   panel state, degradation. A client that sees a new revision refetches the
 *   snapshot (B-15).
 *
 * The polling timer runs only while somebody listens: a board nobody watches
 * must not keep reading the task graph.
 * @module
 */

import {
  BOARD_ZONES,
  type BoardEventFrame,
  type BoardMoves,
  type BoardSnapshot,
  type BoardTaskAvailability,
  type BoardZone,
  type CardCommand,
  type ClockPort,
  type DegradedProjection,
  type Task,
  type TaskGraphPort,
  type TaskId,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import {
  isTaskZone,
  projectBoardSnapshot,
  projectTaskZone,
  type BoardProjectionState,
  type BoardStoredPlacement,
  type BoardTaskFacts,
} from '@dsh-mywork/core'
import type { BoardPersistence, BoardStaleRow, BoardViewRecord } from './board-store.ts'

/**
 * How long a projection is served to a snapshot request without a new backend
 * read. Short enough to be invisible to a person, long enough that a burst of
 * requests costs one read.
 */
export const BOARD_FRESH_MS = 1000

/** Default interval between two background reads while someone is subscribed. */
export const BOARD_POLL_INTERVAL_MS = 4000

/** View the board serves: one default view; `board_view` holds its row. */
export const DEFAULT_BOARD_VIEW_ID = 'default'

/** Zones that hold tasks, in reading order: what a failed read leaves stale. */
const TASK_ZONES: readonly BoardZone[] = Object.freeze(BOARD_ZONES.filter(isTaskZone))

/**
 * Zones a `ready()` + `blocked()` read cannot see.
 *
 * Those two queries answer for the `ready` and `blocked` zones only; a task that
 * is running, under review or finished is in neither answer. They are reported
 * stale instead of being shown as empty.
 */
const PARTIAL_STALE_ZONES: readonly BoardZone[] = Object.freeze(
  TASK_ZONES.filter(zone => zone !== 'ready' && zone !== 'blocked'),
)

/**
 * Default budget of one whole read cycle — graph read and per-card facts
 * together (S5-02). A read that has not finished by then is answered as a
 * `degraded` board; its late result is dropped.
 */
export const BOARD_READ_TIMEOUT_MS = 30_000

/**
 * Default number of timed-out reads whose backend call may still be running
 * before the board stops asking the graph again. One hung `bd` process must not
 * become a new orphaned call on every poll.
 */
export const BOARD_MAX_DETACHED_READS = 1

/**
 * Longest delay a platform timer honours. Node fires a larger `setTimeout`
 * after 1 ms instead, which would turn a generous budget into an instant
 * timeout, so every budget here is refused above it.
 */
export const BOARD_TIMER_MAX_MS = 2_147_483_647

/**
 * Whether `value` is a usable timer budget: a positive integer no platform
 * timer would cut short.
 * @param value - the configured budget.
 */
export function isTimerBudget(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= BOARD_TIMER_MAX_MS
}

/** Timer seam, so a test drives the poll without real time. */
export interface BoardTimers {
  /**
   * Run `callback` every `ms` milliseconds until cleared.
   * @param callback - the work to repeat.
   * @param ms - interval in milliseconds.
   * @returns an opaque handle for {@link BoardTimers.clearInterval}.
   */
  setInterval(callback: () => void, ms: number): unknown
  /**
   * Stop a repeating callback.
   * @param handle - the handle {@link BoardTimers.setInterval} returned.
   */
  clearInterval(handle: unknown): void
  /**
   * Run `callback` once after `ms` milliseconds. Optional: a seam without it
   * gets the platform timer for the read deadline.
   * @param callback - the work.
   * @param ms - delay in milliseconds.
   * @returns an opaque handle for {@link BoardTimers.clearTimeout}.
   */
  setTimeout?(callback: () => void, ms: number): unknown
  /**
   * Cancel a pending {@link BoardTimers.setTimeout}.
   * @param handle - the handle it returned.
   */
  clearTimeout?(handle: unknown): void
}

/** Options accepted by {@link createBoardReadService}. */
export interface BoardReadOptions {
  /**
   * The task graph to read, or `undefined` when no taskgraph adapter is
   * registered.
   *
   * Called on **every** read: the backend row may mount after this service does
   * and may be replaced, so a captured instance would freeze whichever adapter
   * happened to exist first. It must return the **resolved adapter**, not the
   * composition's forwarding proxy — a proxy answers a function for every
   * property, which would make the `list` probe below vacuously true.
   */
  readonly resolveGraph: () => TaskGraphPort | undefined
  /**
   * MyWork-side facts per task (T10), read once per board read through the one
   * batched seam. The production reader joins every fact family — attempt and
   * its count, latest review, pending decision, open integration, evidence refs
   * and session links — over the stores that own them, bounded like the attention
   * batch. Optional: without it no card carries a MyWork-side fact. A throwing
   * answer leaves every card without facts instead of failing the board (the
   * per-family isolation is the reader's job; this seam only guarantees a throw
   * costs facts, never the snapshot).
   */
  readonly factsOf?: (tasks: readonly Task[]) => ReadonlyMap<TaskId, BoardTaskFacts> | Promise<ReadonlyMap<TaskId, BoardTaskFacts>>
  /** Time source for `generatedAt` and `snapshotAt`. */
  readonly clock: ClockPort
  /** Interval between background reads while subscribed; default {@link BOARD_POLL_INTERVAL_MS}. */
  readonly pollIntervalMs?: number
  /**
   * How long a projection answers `snapshot()` without a new backend read;
   * default `0` (always read). The controller passes {@link BOARD_FRESH_MS}.
   */
  readonly freshMs?: number
  /** Identifier of this service run. A new epoch tells clients that revisions restarted. */
  readonly epoch: string
  /** View the snapshot is built for; default {@link DEFAULT_BOARD_VIEW_ID}. */
  readonly viewId?: string
  /** Timer seam; defaults to the platform timers, unref'd so a poll never holds the process open. */
  readonly timers?: BoardTimers
  /**
   * Budget of one read cycle (graph read plus facts); default
   * {@link BOARD_READ_TIMEOUT_MS}. Past it the read is answered `degraded`, and
   * whatever the backend answers later is dropped.
   */
  readonly readTimeoutMs?: number
  /**
   * Timed-out reads whose backend call may still be running before the graph is
   * not asked again until one of them settles; default {@link BOARD_MAX_DETACHED_READS}.
   */
  readonly maxDetachedReads?: number
  /**
   * The board's tables, or `undefined` while there are none (the store is not
   * open yet, or this deployment has none). Called on every read: the store
   * opens after this service is built. A persistence that throws is treated as
   * absent for that read — the board still shows, on in-memory counters.
   */
  readonly persistence?: () => BoardPersistence | undefined
  /**
   * Whether this service may write the projection memo and tidy placements
   * (T11). A follower that does not hold the controller lease still reads — it
   * must show the same board — but it never overwrites the leader's durable
   * counters. Default: `true` (the single-controller and test path). A throwing
   * predicate is treated as `false`: a writer must be provable, not assumed.
   */
  readonly writer?: () => boolean
  /**
   * The moves the board accepts right now, or `undefined` for a read-only
   * board. Called on every read; the snapshot carries the answer (B-35).
   */
  readonly moves?: () => BoardMoves | undefined
  /**
   * The operator commands this deployment accepts (T08-A2, D-07), or `undefined`
   * when it publishes no command surface. Called on every read, like {@link moves};
   * the snapshot carries the answer so a client learns it may write.
   */
  readonly commands?: () => readonly CardCommand[] | undefined
}

/** The read-only board, as the HTTP layer sees it. */
export interface BoardReadService {
  /**
   * Read the graph and return the board.
   *
   * Concurrent callers share one in-flight read, so a burst of requests costs
   * the task graph one read. It does not reject for an unreadable graph: that
   * is a `degraded` snapshot, not an exception.
   */
  snapshot(): Promise<BoardSnapshot>
  /** The invalidation frame of the last projection, or `undefined` before the first read. */
  current(): BoardEventFrame | undefined
  /**
   * Listen for frames. A listener is called only when `boardRevision` or the
   * cursor changed since the previous projection, never with cards.
   * @param listener - called with each new frame; one that throws never affects another.
   * @param onEnd - called once if the board stops while the listener is still
   * subscribed, so a stream built on it can end instead of idling forever.
   * @returns an idempotent unsubscribe. The poll stops with the last one.
   */
  subscribe(listener: (frame: BoardEventFrame) => void, onEnd?: () => void): () => void
  /** Read the graph now and notify listeners if the board changed. */
  refresh(): Promise<void>
  /**
   * Answer where one deep-linked task stands (T10, D-31-4). The snapshot is the
   * first source; when the task is not on it, the resolved graph's optional
   * `lookup` is asked. A graph that cannot answer yields `unknown`, never a
   * guessed archive.
   * @param taskId - the task the URL named.
   */
  taskAvailability(taskId: TaskId): Promise<BoardTaskAvailability>
  /**
   * A projection that started **after** this call: a read already in flight is
   * awaited and then a new one is made, so a write that just landed is seen.
   * The command service decides against this, never against a cached board.
   */
  fresh(): Promise<BoardSnapshot>
  /** Stop polling, end every subscription (calling its `onEnd`) and drop it; idempotent. */
  stop(): void
}

/** Task data kept so a failed read can keep showing the last good board. */
interface LastGood {
  readonly tasks: readonly Task[]
  readonly facts: ReadonlyMap<TaskId, BoardTaskFacts>
  readonly generatedAt: number
}

/** The stored side of one projection: whose counters, which placements. */
interface Stored {
  /** Persistence of this read, when it answered. */
  readonly persistence?: BoardPersistence
  /** Epoch the counters of this read belong to. */
  readonly epoch: string
  /** The memo to continue from under that epoch, if any. */
  readonly previous?: BoardProjectionState
  /** Stored placements, empty without persistence. */
  readonly placements: ReadonlyMap<TaskId, BoardStoredPlacement>
  /**
   * The board has tables but they could not be read this time. The projection
   * then shows derived order — and must not offer moves: a move decided against
   * that picture would rewrite the zone with it and erase the person's order.
   */
  readonly unreadable?: boolean
}

/** What one read of the graph produced. */
interface GraphRead {
  readonly tasks: readonly Task[]
  /** Set when the read was incomplete; the snapshot is then `degraded`. */
  readonly partial: boolean
}

/** The platform timers, unref'd so an idle poll never keeps the host alive. */
const platformTimers: Required<BoardTimers> = Object.freeze({
  setInterval(callback: () => void, ms: number): unknown {
    const handle = setInterval(callback, ms)
    handle.unref()
    return handle
  },
  clearInterval(handle: unknown): void {
    clearInterval(handle as NodeJS.Timeout)
  },
  setTimeout(callback: () => void, ms: number): unknown {
    const handle = setTimeout(callback, ms)
    handle.unref()
    return handle
  },
  clearTimeout(handle: unknown): void {
    clearTimeout(handle as NodeJS.Timeout)
  },
})

/** A read cycle that ran out of its budget; `code` is what the degradation names. */
class BoardReadTimeout extends Error {
  readonly code = 'READ_TIMEOUT'
}

/** The graph was not asked: earlier timed-out reads are still running in the backend. */
class BoardReadDetached extends Error {
  readonly code = 'READ_PENDING'
}

/**
 * The stable failure code of a thrown value, for a `detail` that must not leak.
 *
 * A `detail` is shown to the user and is part of the envelope fingerprint, so it
 * carries only the machine code — never a message, a path or a stack, which would
 * both leak and change on every failure.
 */
function failureCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code: unknown }).code
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code
  }
  return 'UNKNOWN'
}

/** The workspace every task names, or `undefined` when there is none or they differ. */
function commonWorkspace(tasks: readonly Task[]): WorkspaceId | undefined {
  const first = tasks[0]?.workspaceId
  if (first === undefined) return undefined
  return tasks.every(task => task.workspaceId === first) ? first : undefined
}

/**
 * Read every task the graph can report.
 *
 * With `list()` that is the whole graph. Without it, the union of `ready()` and
 * `blocked()` — each ref read back with `get()` so the card carries the real
 * state — and the result is flagged partial, because those two queries cannot see
 * a running, reviewed or finished task.
 *
 * A failed call fails the read only once **every** call it started has settled:
 * the read's deadline counts backend calls still running, and `Promise.all`
 * would reject at the first failure while a sibling keeps hanging, uncounted.
 */
async function readGraph(graph: TaskGraphPort): Promise<GraphRead> {
  if (typeof graph.list === 'function') {
    return { tasks: await graph.list(), partial: false }
  }
  const refs = await settleAll<readonly { readonly id: TaskId }[]>([() => graph.ready(), () => graph.blocked()])
  const ids = [...new Set(refs.flat().map(ref => ref.id))]
  const tasks = await settleAll(ids.map(id => () => graph.get(id)))
  return { tasks, partial: true }
}

/**
 * Start every call, wait until all of them settled, then answer their values
 * or throw the first failure. A call that throws synchronously counts as a
 * failure, not as an escape that leaves its siblings unobserved.
 * @param calls - the calls, started in order.
 */
async function settleAll<T>(calls: readonly (() => Promise<T>)[]): Promise<T[]> {
  const settled = await Promise.allSettled(calls.map(call => Promise.resolve().then(call)))
  const failed = settled.find(result => result.status === 'rejected')
  if (failed !== undefined) throw failed.reason
  return settled.map(result => (result as PromiseFulfilledResult<T>).value)
}

/**
 * Create the board read service.
 *
 * Nothing is read at creation: the first read happens on the first `snapshot()`,
 * `refresh()` or `subscribe()`, so mounting the controller never touches the
 * task graph.
 * @param options - graph resolver, clock, epoch and optional seams.
 * @throws {TypeError} when `epoch` is blank or `pollIntervalMs` is not a positive integer.
 */
export function createBoardReadService(options: BoardReadOptions): BoardReadService {
  if (typeof options.epoch !== 'string' || options.epoch === '') {
    throw new TypeError('dsh-mywork: the board read service needs a non-empty epoch')
  }
  const pollIntervalMs = options.pollIntervalMs ?? BOARD_POLL_INTERVAL_MS
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new TypeError(`dsh-mywork: pollIntervalMs must be a positive integer, received ${String(pollIntervalMs)}`)
  }
  const readTimeoutMs = options.readTimeoutMs ?? BOARD_READ_TIMEOUT_MS
  if (!isTimerBudget(readTimeoutMs)) {
    throw new TypeError(`dsh-mywork: readTimeoutMs must be a positive integer of at most ${String(BOARD_TIMER_MAX_MS)} ms, received ${String(readTimeoutMs)}`)
  }
  const maxDetachedReads = options.maxDetachedReads ?? BOARD_MAX_DETACHED_READS
  if (!Number.isInteger(maxDetachedReads) || maxDetachedReads < 1) {
    throw new TypeError(`dsh-mywork: maxDetachedReads must be a positive integer, received ${String(maxDetachedReads)}`)
  }
  const freshMs = Math.max(0, options.freshMs ?? 0)
  const viewId = options.viewId ?? DEFAULT_BOARD_VIEW_ID
  const timers = options.timers ?? platformTimers
  // A seam with both one-shot methods drives the deadline; one with neither gets
  // the platform's. Never one of each: a handle must go back to its own timer.
  const oneShot = timers.setTimeout !== undefined && timers.clearTimeout !== undefined ? timers : platformTimers
  const setTimer = (callback: () => void, ms: number): unknown => oneShot.setTimeout?.(callback, ms)
  const clearTimer = (handle: unknown): void => oneShot.clearTimeout?.(handle)
  const { clock, epoch } = options

  /** Listener → its end callback (a no-op when the subscriber gave none). */
  const listeners = new Map<(frame: BoardEventFrame) => void, () => void>()
  let projection: BoardProjectionState | undefined
  /** Epoch `projection` belongs to; a different epoch never continues it. */
  let projectionEpoch = epoch
  /** Epoch and memo of the stored view, read once per persistence. */
  let opened: { readonly persistence: BoardPersistence; readonly epoch: string; readonly state?: BoardProjectionState; readonly writable: boolean } | undefined
  /** The memo the store is known to hold, so an unchanged one is not rewritten and a failed save is retried. */
  let savedMemo: { readonly persistence: BoardPersistence; readonly epoch: string; readonly json: string } | undefined
  let latest: BoardSnapshot | undefined
  let lastGood: LastGood | undefined
  let inflight: Promise<BoardSnapshot> | undefined
  let timer: unknown
  let stopped = false
  /**
   * Bumped by `stop()`. A read started under an older generation finishes for
   * its own caller but saves, tidies and publishes nothing.
   */
  let generation = 0
  /**
   * Timed-out reads whose backend calls have not settled yet, per adapter: a
   * hung adapter must not keep a replacement one from being asked, and a late
   * settle only ever releases the count of the adapter it was charged to.
   */
  const detached = new WeakMap<TaskGraphPort, number>()

  const frameOf = (snapshot: BoardSnapshot): BoardEventFrame =>
    Object.freeze({
      boardRevision: snapshot.boardRevision,
      cursor: snapshot.cursor,
      panelState: snapshot.panelState,
      ...(snapshot.degraded === undefined ? {} : { degraded: snapshot.degraded }),
    })

  /**
   * The MyWork-side facts of this read, through the one batched seam (T10).
   *
   * One call for the whole read, never one call per card: the seam's reader
   * bounds the batch and isolates its families, so a failing source costs its
   * own fields only. A throw from the seam itself costs every card's facts, not
   * the snapshot — a board that cannot read MyWork's records still shows the
   * graph's cards, exactly as it does without a seam at all.
   */
  const factsOf = async (tasks: readonly Task[]): Promise<ReadonlyMap<TaskId, BoardTaskFacts>> => {
    const seam = options.factsOf
    if (seam === undefined) return new Map()
    try {
      return await seam(tasks)
    } catch {
      // Unreadable MyWork records: the cards show their lane and state only.
      return new Map()
    }
  }

  /**
   * Keep the degradation's `snapshotAt` when nothing but the clock changed.
   *
   * Without this, a graph that stays unreadable (or stays partial) would mint a
   * new `snapshotAt` on every poll, move the envelope fingerprint, and make the
   * board revision tick forever — the exact refetch storm a revision exists to
   * prevent.
   */
  const stabilised = (candidate: DegradedProjection): DegradedProjection => {
    const before = latest?.degraded
    return before !== undefined
      && before.reason === candidate.reason
      && before.detail === candidate.detail
      && before.staleZones.join() === candidate.staleZones.join()
      ? before
      : candidate
  }

  /**
   * Whether this read may write the memo. The lease predicate is asked on every
   * write, not cached at construction: a controller can acquire or lose the
   * lease while the board is mounted (T11).
   */
  const mayWrite = (): boolean => {
    try {
      return options.writer === undefined || options.writer() === true
    } catch {
      return false
    }
  }

  /**
   * The stored side of this read. The view's epoch and memo are read once per
   * persistence; placements on every read, because the command service writes
   * them. A persistence that throws reads as none: the board keeps showing.
   */
  const storedSide = (): Stored => {
    let persistence: BoardPersistence | undefined
    try {
      persistence = options.persistence?.()
    } catch {
      persistence = undefined
    }
    if (persistence !== undefined) {
      try {
        const reopening = opened !== undefined && opened.writable === false && mayWrite()
        if (opened === undefined || opened.persistence !== persistence || reopening) {
          // A clock reading alone could repeat across restarts (a frozen or
          // reset clock); the random tail makes a minted epoch new for certain.
          const writable = mayWrite()
          const view: BoardViewRecord = writable
            ? persistence.openView(viewId, () => `${clock.now().toString(36)}${globalThis.crypto.randomUUID().slice(0, 8)}`)
            : persistence.readView?.(viewId) ?? { epoch }
          opened = { persistence, ...view, writable }
          if (reopening) {
            // The same service just acquired the lease. Its in-memory
            // projection may be ahead of the store (a follower can read a graph
            // change the leader has not saved), in which case keeping it is the
            // only way to preserve a monotonic cursor; if the store is ahead,
            // adopt the leader's memo. Equal revisions with different content
            // keep the local state so the next projection advances above it.
            const local = projection
            if (local === undefined || (view.state !== undefined && view.state.boardRevision > local.boardRevision)) {
              projection = view.state
              projectionEpoch = view.epoch
            } else {
              // Keep the ahead local lineage, but under the store's epoch so the
              // `previous` selection below actually sees it.
              projection = local
              projectionEpoch = view.epoch
            }
          }
          if (view.state !== undefined) savedMemo = { persistence, epoch: view.epoch, json: JSON.stringify(view.state) }
        }
        const placements = persistence.placements(viewId)
        const previous = projectionEpoch === opened.epoch ? projection : opened.state
        return { persistence, epoch: opened.epoch, ...(previous === undefined ? {} : { previous }), placements }
      } catch {
        // The tables could not be read: the in-memory counters carry on, and the
        // board shows, but takes no move until the tables answer again.
        const previous = projectionEpoch === epoch ? projection : undefined
        return { epoch, ...(previous === undefined ? {} : { previous }), placements: new Map(), unreadable: true }
      }
    }
    const previous = projectionEpoch === epoch ? projection : undefined
    return { epoch, ...(previous === undefined ? {} : { previous }), placements: new Map() }
  }

  /**
   * Keep the memo of a finished projection, in memory and in the store. The store
   * is written whenever the memo differs from the one it **holds** — not from the
   * one last projected — so a save that failed is retried on the next read
   * instead of waiting for the content to change again; until it lands, a
   * restart could otherwise reissue a revision a client saw under the same epoch.
   */
  const remember = (stored: Stored, state: BoardProjectionState, gen: number): void => {
    // A read that outlived `stop()` keeps no memo: the revisions it would save
    // were decided against a board this service no longer answers for.
    if (gen !== generation) return
    projection = state
    projectionEpoch = stored.epoch
    const persistence = stored.persistence
    if (persistence === undefined || !mayWrite()) return
    const json = JSON.stringify(state)
    if (savedMemo?.persistence === persistence && savedMemo.epoch === stored.epoch && savedMemo.json === json) return
    try {
      const saved = persistence.saveProjection(viewId, stored.epoch, state)
      if (saved === false) {
        // Another writer holds a higher memo for this epoch. Drop the cached
        // view and local lineage so the next read re-opens the store and adopts
        // the winner; otherwise this service would serve its lower revisions
        // forever while every save is refused (T11 delta review).
        opened = undefined
        projection = undefined
        projectionEpoch = ''
        return
      }
      savedMemo = { persistence, epoch: stored.epoch, json }
      if (opened !== undefined && opened.persistence === persistence) opened = { ...opened, state }
    } catch {
      // Not saved: `savedMemo` still names the old memo, so the next read retries.
    }
  }

  /**
   * After a **complete** read, drop what the stored rows say that is no longer
   * true. A row whose task left the graph, or now renders in another zone, is
   * deleted: it is ignored today, and kept it would bring an old order and an
   * old reason back if the task ever returned to that zone by another path. A
   * row whose task changed state inside its zone keeps its place and loses its
   * reason, which was given for the old state. The projection already ignores
   * both, so this moves no revision; it writes only when something is stale.
   */
  const tidy = (stored: Stored, tasks: readonly Task[], gen: number): void => {
    const persistence = stored.persistence
    if (gen !== generation || persistence === undefined || !mayWrite() || stored.placements.size === 0) return
    const byId = new Map(tasks.map(task => [task.id, task]))
    // The rows are passed as read: the store touches a row only if it is still
    // that row. The placements were read before the graph, and a move can land
    // its fresh row in between; that row must not be "tidied" away.
    const forget: BoardStaleRow[] = []
    const clear: BoardStaleRow[] = []
    for (const [taskId, row] of stored.placements) {
      const task = byId.get(taskId)
      const seen = { taskId, zone: row.zone, exactState: row.exactState, order: row.order }
      if (task === undefined || projectTaskZone(task.state) !== row.zone) forget.push(seen)
      else if (row.exactState !== task.state && row.reason !== undefined) clear.push(seen)
    }
    try {
      persistence.forgetPlacements(viewId, forget)
      persistence.clearReasons(viewId, clear)
    } catch {
      // Stale rows stay ignored; the next complete read tries again.
    }
  }

  /** The moves the snapshot carries, or none when the board cannot write. */
  const movesNow = (): BoardMoves | undefined => {
    try {
      return options.moves?.()
    } catch {
      return undefined
    }
  }

  /** The operator command surface the snapshot carries, or none when this deployment has no operator. */
  const commandsNow = (): readonly CardCommand[] | undefined => {
    try {
      return options.commands?.()
    } catch {
      return undefined
    }
  }

  /** Project `tasks` (the last good ones) under a degradation. */
  const projectDegraded = (
    base: { readonly viewId: string; readonly epoch: string; readonly at: number; readonly previous?: BoardProjectionState },
    stored: Stored,
    degraded: DegradedProjection,
    kept: LastGood | undefined,
    gen: number,
  ): BoardSnapshot => {
    const workspaceId = kept === undefined ? undefined : commonWorkspace(kept.tasks)
    // A degraded board accepts no move: it is showing cards it could not
    // confirm, and a move decided against them could undo someone else's.
    const result = projectBoardSnapshot({
      ...base,
      tasks: kept?.tasks ?? [],
      ...(kept === undefined ? {} : { facts: kept.facts }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      placements: stored.placements,
      degraded: stabilised(degraded),
    })
    remember(stored, result.state, gen)
    return result.snapshot
  }

  /**
   * The graph read and the per-card facts under one deadline (S5-02). Past it
   * the cycle fails with `READ_TIMEOUT` and the backend's late answer is
   * dropped: nothing that settles after the deadline reaches a projection.
   * The deadline frees the board, it does not stop the backend — so while
   * {@link maxDetachedReads} such reads of this adapter have not settled, it is
   * not asked again (`READ_PENDING`), and a hung backend costs a bounded number
   * of calls, not one per poll. Reads resume as soon as one of them settles;
   * the backend's own process timeout is what ends a truly hung call.
   */
  const boundedRead = (graph: TaskGraphPort): Promise<{ readonly read: GraphRead; readonly facts: ReadonlyMap<TaskId, BoardTaskFacts> }> => {
    if ((detached.get(graph) ?? 0) >= maxDetachedReads) {
      return Promise.reject(new BoardReadDetached('dsh-mywork: an earlier board read has not finished in the task graph'))
    }
    const work = (async () => {
      const read = await readGraph(graph)
      return { read, facts: await factsOf(read.tasks) }
    })()
    return new Promise((done, fail) => {
      let late = false
      const handle = setTimer(() => {
        late = true
        detached.set(graph, (detached.get(graph) ?? 0) + 1)
        fail(new BoardReadTimeout(`dsh-mywork: the board read did not finish within ${String(readTimeoutMs)} ms`))
      }, readTimeoutMs)
      const settle = (): boolean => {
        if (late) {
          detached.set(graph, Math.max(0, (detached.get(graph) ?? 0) - 1))
          return false
        }
        clearTimer(handle)
        return true
      }
      work.then(value => {
        if (settle()) done(value)
      }, (error: unknown) => {
        if (settle()) fail(error)
      })
    })
  }

  /** One read of the graph and one projection of it. */
  const readAndProject = async (gen: number): Promise<BoardSnapshot> => {
    const at = clock.now()
    const stored = storedSide()
    const base = { viewId, epoch: stored.epoch, at, ...(stored.previous === undefined ? {} : { previous: stored.previous }) }
    let read: GraphRead
    let facts: ReadonlyMap<TaskId, BoardTaskFacts>
    try {
      const graph = options.resolveGraph()
      if (graph === undefined) {
        const result = projectBoardSnapshot({ ...base, tasks: [], registered: false })
        remember(stored, result.state, gen)
        return result.snapshot
      }
      const bounded = await boundedRead(graph)
      read = bounded.read
      facts = bounded.facts
    } catch (error) {
      // A graph that could not be read. The board keeps showing the last good
      // cards and says so; it is never empty and never an exception.
      return projectDegraded(
        base,
        stored,
        {
          reason: 'adapter-unavailable',
          detail: `the task graph could not be read (${failureCode(error)})`,
          snapshotAt: lastGood?.generatedAt ?? at,
          staleZones: TASK_ZONES,
        },
        lastGood,
        gen,
      )
    }

    const workspaceId = commonWorkspace(read.tasks)
    const moves = read.partial || stored.unreadable === true ? undefined : movesNow()
    const commands = read.partial || stored.unreadable === true ? undefined : commandsNow()
    try {
      const result = projectBoardSnapshot({
        ...base,
        tasks: read.tasks,
        facts,
        placements: stored.placements,
        ...(moves === undefined ? {} : { moves }),
        ...(commands === undefined ? {} : { commands }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(read.partial
          ? {
              degraded: stabilised({
                reason: 'partial-read',
                detail: 'the task graph has no list(); only ready and blocked tasks could be read',
                snapshotAt: at,
                staleZones: PARTIAL_STALE_ZONES,
              }),
            }
          : {}),
      })
      remember(stored, result.state, gen)
      if (gen === generation) lastGood = { tasks: read.tasks, facts, generatedAt: at }
      if (!read.partial) tidy(stored, read.tasks, gen)
      return result.snapshot
    } catch (error) {
      // The graph answered with a set the projector refuses (a duplicated task
      // id): the graph and the board disagree, which is what
      // `reconciliation-pending` names. The last good cards stay on screen.
      return projectDegraded(
        base,
        stored,
        {
          reason: 'reconciliation-pending',
          detail: `the task graph answered with an inconsistent task set (${failureCode(error)})`,
          snapshotAt: lastGood?.generatedAt ?? at,
          staleZones: TASK_ZONES,
        },
        lastGood,
        gen,
      )
    }
  }

  /** Publish a finished projection and notify listeners if the board moved. */
  const publish = (snapshot: BoardSnapshot): void => {
    const before = latest
    latest = snapshot
    if (before !== undefined && before.boardRevision === snapshot.boardRevision && before.cursor === snapshot.cursor) {
      return
    }
    const frame = frameOf(snapshot)
    for (const listener of [...listeners.keys()]) {
      try {
        listener(frame)
      } catch {
        // One broken listener (a closed socket, say) must not starve the others.
      }
    }
  }

  const run = (): Promise<BoardSnapshot> => {
    if (inflight !== undefined) return inflight
    const gen = generation
    const pending = readAndProject(gen)
      .then(snapshot => {
        if (gen === generation) publish(snapshot)
        return snapshot
      })
      .finally(() => {
        if (inflight === pending) inflight = undefined
      })
    inflight = pending
    return pending
  }

  const startPolling = (): void => {
    if (timer !== undefined || stopped) return
    timer = timers.setInterval(() => {
      // A poll that fails must never become an unhandled rejection: the read
      // already turned the failure into a degraded snapshot.
      run().catch(() => undefined)
    }, pollIntervalMs)
  }

  const stopPolling = (): void => {
    if (timer === undefined) return
    timers.clearInterval(timer)
    timer = undefined
  }

  return Object.freeze({
    snapshot(): Promise<BoardSnapshot> {
      // Sequential reads from several tabs (or a client in a loop) would each
      // spawn a backend read; a projection younger than the freshness window is
      // as current as the graph can be asked to be, so it is served as is. A read
      // never moves the revision either way.
      if (latest !== undefined && inflight === undefined && clock.now() - latest.generatedAt < freshMs) {
        return Promise.resolve(latest)
      }
      return run()
    },
    current(): BoardEventFrame | undefined {
      return latest === undefined ? undefined : frameOf(latest)
    },
    subscribe(listener: (frame: BoardEventFrame) => void, onEnd?: () => void): () => void {
      if (stopped) {
        onEnd?.()
        return () => undefined
      }
      listeners.set(listener, onEnd ?? (() => undefined))
      startPolling()
      // A first subscriber on a board nobody has read yet would otherwise wait a
      // whole poll interval for its first frame.
      if (latest === undefined) run().catch(() => undefined)
      let open = true
      return () => {
        if (!open) return
        open = false
        listeners.delete(listener)
        if (listeners.size === 0) stopPolling()
      }
    },
    async refresh(): Promise<void> {
      await run()
    },
    async taskAvailability(taskId: TaskId): Promise<BoardTaskAvailability> {
      if (latest !== undefined && latest.zones.some(zone => zone.cards.some(card => card.taskId === taskId))) {
        return Object.freeze({ taskId, state: 'present', source: 'snapshot' })
      }
      let graph: TaskGraphPort | undefined
      try {
        graph = options.resolveGraph()
      } catch {
        return Object.freeze({ taskId, state: 'unknown', source: 'none', reason: 'resolver-failed' })
      }
      if (graph === undefined) {
        return Object.freeze({ taskId, state: 'unknown', source: 'none', reason: 'no-taskgraph-adapter' })
      }
      if (typeof graph.lookup === 'function') {
        try {
          const found = await graph.lookup(taskId)
          if (found.state === 'present' || found.state === 'archived' || found.state === 'absent') {
            return Object.freeze({ taskId, state: found.state, source: 'graph' })
          }
          return Object.freeze({ taskId, state: 'unknown', source: 'graph', reason: found.reason ?? 'graph-unknown' })
        } catch {
          return Object.freeze({ taskId, state: 'unknown', source: 'graph', reason: 'graph-error' })
        }
      }
      // A listing backend can prove presence but not archive: absence from a
      // successful list is not the same claim as "archived", so it stays unknown.
      if (typeof graph.list === 'function') {
        try {
          const tasks = await graph.list()
          if (tasks.some(task => task.id === taskId)) {
            return Object.freeze({ taskId, state: 'present', source: 'graph' })
          }
          return Object.freeze({ taskId, state: 'unknown', source: 'graph', reason: 'no-archive-source' })
        } catch {
          return Object.freeze({ taskId, state: 'unknown', source: 'graph', reason: 'graph-error' })
        }
      }
      return Object.freeze({ taskId, state: 'unknown', source: 'graph', reason: 'lookup-unsupported' })
    },
    async fresh(): Promise<BoardSnapshot> {
      const pending = inflight
      if (pending !== undefined) await pending.catch(() => undefined)
      return run()
    },
    stop(): void {
      if (stopped) return
      stopped = true
      generation += 1
      // A read in flight belongs to the old generation; a call after the stop
      // starts its own instead of joining it.
      inflight = undefined
      stopPolling()
      const ends = [...listeners.values()]
      listeners.clear()
      for (const end of ends) {
        try {
          end()
        } catch {
          // An end callback that throws must not keep the others open.
        }
      }
    },
  })
}
