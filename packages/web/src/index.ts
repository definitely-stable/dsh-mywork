/**
 * Host entry of the MyWork UI package.
 *
 * The package's value today is its BROWSER half: `exports["./client"]` is a
 * classic script the page module system registers, and the `dsh.client`
 * declaration in `package.json` is what makes the client scan load it
 * (`packages/client/modules/src/index.ts`, `parseDshClient` + `clientExportOf`).
 * The host half exists because a profile row mounts a package, not a subpath:
 * the Loader resolves `exports["."]` and needs a plugin face there.
 * @module @dsh-mywork/web
 */

/** Plugin name: the bare package name the profile row must use. */
export const name = '@dsh-mywork/web'

/**
 * Mount the host half for one composition row.
 *
 * Deliberately empty. The board's host face — the projection and its HTTP/SSE
 * routes — lives in the controller, which owns the task graph it projects
 * (ADR-029); a second host service here would be a second source of truth for
 * the board. A row that mounts this package is valid and silent.
 */
export function apply(): void {}

/**
 * Fail states the board page must render instead of an empty success (W3
 * sub-04 COPY; plan §6D). The names are the operator contract: a silent empty
 * panel is the defect this list exists to prevent.
 */
export const BOARD_FAIL_STATES = Object.freeze([
  'notMounted',
  'degraded',
  'unauthorized',
  'forbidden',
  'locked',
  'timeout',
] as const)

/** One operator-visible board fail state. */
export type BoardFailState = (typeof BOARD_FAIL_STATES)[number]

/** What one capability probe observed: a transport failure, an HTTP status, or an absent host half. */
export interface BoardProbeOutcome {
  /** The host half (controller row) is not mounted at all. */
  readonly notMounted?: boolean
  /** The probe did not settle inside its own deadline. */
  readonly timedOut?: boolean
  /** HTTP status of the snapshot probe, when one was received. */
  readonly status?: number
  /** The connection fence reported "locked" (Host/Origin or browser auth refused). */
  readonly locked?: boolean
  /** The transport failed before an HTTP status existed. */
  readonly error?: unknown
}

/**
 * Map one capability-probe outcome to the fail state the page shows.
 *
 * `undefined` means the board answered with its own JSON envelope: the success
 * path, and the only path that may render an empty board as "no tasks".
 * @param outcome - what the probe observed.
 * @returns the fail state to show, or `undefined` on success.
 */
export function classifyBoardProbe (outcome: BoardProbeOutcome): BoardFailState | undefined {
  if (outcome.notMounted === true) return 'notMounted'
  if (outcome.timedOut === true) return 'timeout'
  if (outcome.locked === true) return 'locked'
  if (outcome.error !== undefined && outcome.status === undefined) return 'degraded'
  if (outcome.status === undefined) return 'degraded'
  if (outcome.status >= 200 && outcome.status < 300) return undefined
  if (outcome.status === 401) return 'unauthorized'
  if (outcome.status === 403) return 'forbidden'
  if (outcome.status === 423) return 'locked'
  if (outcome.status >= 500) return 'degraded'
  return 'degraded'
}

/** The injected probe a {@link createBoardBootSelfCheck} drives. */
export type BoardProbe = () => Promise<BoardProbeOutcome>

/** A mounted boot self-check: start it with the plugin, stop it with the plugin's fiber. */
export interface BoardBootSelfCheck {
  start(): void
  stop(): void
  state(): BoardFailState | undefined
  /** Re-run the probe after a fail state (the panel's retry action owns the button). */
  retry(): void
  /** Subscribe to each settled outcome; returns the unsubscribe. */
  subscribe(listener: () => void): () => void
}

/**
 * Build the board's boot self-check (E-03 / plan §6D): one capability probe at
 * mount, whose fail state is reported instead of leaving an empty panel.
 *
 * The probe and the reporter are injected, so the same object is unit-tested
 * without a browser and the browser half wires `fetch` in. A probe that throws
 * is a fail state, never a silent success.
 * @param probe - the capability probe to run once when started.
 * @param report - called with the fail state on failure, or `undefined` on success.
 * @param options - optional deadline (ms) after which the probe counts as a timeout.
 * @returns the self-check handle the plugin's `ctx.effect` owns.
 */
export function createBoardBootSelfCheck (
  probe: BoardProbe,
  report: (state: BoardFailState | undefined) => void,
  options: { readonly timeoutMs?: number } = {},
): BoardBootSelfCheck {
  const timeoutMs = options.timeoutMs ?? 10_000
  let current: BoardFailState | undefined
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of listeners) listener()
  }
  const finish = (outcome: BoardProbeOutcome): void => {
    if (stopped) return
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    current = classifyBoardProbe(outcome)
    notify()
    report(current)
  }
  const run = (): void => {
    timer = setTimeout(() => { finish({ timedOut: true }) }, timeoutMs)
    void probe().then(finish, error => { finish({ error }) })
  }
  return {
    start(): void {
      stopped = false
      run()
    },
    stop(): void {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    },
    state(): BoardFailState | undefined {
      return current
    },
    retry(): void {
      // A retry after the plugin fiber stopped would report into a dead page.
      if (stopped) return
      run()
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
