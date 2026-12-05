/** Durable call timing and provider admission; financial accounting stays in model_request. */
import type { ClockPort, ModelRoute } from '@dsh-mywork/contracts'
import { systemClock } from '@dsh-mywork/core'
import type { Migration, MigrationContext, MyWorkStore, MyWorkTransaction, SqlReader, SqlRow } from '@dsh-mywork/storage'

export const MODEL_REQUEST_CALL_SCHEMA_NAME = 'model-request-call'
export const MODEL_REQUEST_CALL_ALLOCATION_KEY = 'model-request-call'
export const MODEL_REQUEST_CALL_TABLE = 'model_request_call'

// Frozen migration text: changes to this schema require a new allocated migration.
const MODEL_REQUEST_CALL_DDL = `
CREATE TABLE model_request_call (
  call_id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_key TEXT NOT NULL REFERENCES model_request (request_key),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'active', 'closed', 'unknown')),
  queued_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  closed_at INTEGER,
  outcome TEXT,
  queue_wait_ms INTEGER CHECK (queue_wait_ms IS NULL OR queue_wait_ms >= 0),
  wall_time_ms INTEGER CHECK (wall_time_ms IS NULL OR wall_time_ms >= 0),
  peak_concurrency INTEGER NOT NULL DEFAULT 0 CHECK (peak_concurrency >= 0),
  UNIQUE (request_key, ordinal)
) STRICT;
CREATE INDEX model_request_call_provider ON model_request_call (provider, state, call_id);
`

/** Allocate only at the tail of the controller's migration journal. */
export function createModelRequestCallMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) throw new TypeError('model-request-call migration requires a positive allocated version')
  return Object.freeze({ version, name: MODEL_REQUEST_CALL_SCHEMA_NAME, up(context: MigrationContext): void { context.exec(MODEL_REQUEST_CALL_DDL) } })
}

export interface ModelRequestCallIdentity {
  readonly requestKey: string
  readonly ordinal: number
}

export interface ModelRequestCall extends ModelRequestCallIdentity {
  readonly route: ModelRoute
  readonly state: 'queued' | 'active' | 'closed' | 'unknown'
  readonly queuedAt: number
  readonly dispatchedAt: number | null
  readonly closedAt: number | null
  readonly outcome: string | null
  readonly queueWaitMs: number | null
  readonly wallTimeMs: number | null
}

export interface ModelRequestCallRecoveryProof {
  /** Positive evidence from the runtime, never an epoch or an expired lease. */
  readonly isComplete?: (call: ModelRequestCall) => boolean
  /** Positive evidence that the downstream iterator can no longer run. */
  readonly isQuiescent?: (call: ModelRequestCall) => boolean
}

export interface ModelRequestCallProviderDiagnostic {
  readonly provider: string
  readonly configured: number | null
  readonly enforced: boolean
  readonly active: number
  readonly queued: number
  readonly unknown: number
  readonly peakConcurrency: number
  readonly wallTimeComplete: boolean
}

export interface ModelRequestCallDiagnostics {
  readonly available: boolean
  readonly providers: readonly ModelRequestCallProviderDiagnostic[]
  readonly wallTimeComplete: boolean
  /** Calls closed with a provider quota failure code (`QUOTA`, `ACCOUNT_QUOTA`). */
  readonly quotaFailures: number
  /** Most recent quota failure close time, when there was one. */
  readonly lastQuotaFailureAt?: number
}

export interface ModelRequestCallsDeps {
  readonly store: () => MyWorkStore | undefined
  readonly clock?: ClockPort
  readonly providerConcurrency?: Readonly<Record<string, number>>
  /** Revalidate ownership, durable reservation, and actual route in the dispatch transaction. */
  readonly validateDispatch: (tx: MyWorkTransaction, call: ModelRequestCall) => void
}

export interface ModelRequestCalls {
  queue(input: { readonly requestKey: string; readonly route: ModelRoute; readonly signal?: AbortSignal }): ModelRequestCallIdentity
  acquire(identity: ModelRequestCallIdentity, signal?: AbortSignal): Promise<ModelRequestCall>
  /** Call from downstream iterator finally, not merely from its abort signal. */
  close(identity: ModelRequestCallIdentity, outcome?: string): void
  recover(proof?: ModelRequestCallRecoveryProof): void
  shutdown(): void
  diagnostics(): ModelRequestCallDiagnostics
}

function callFromRow(row: SqlRow): ModelRequestCall {
  return {
    requestKey: String(row.request_key), ordinal: Number(row.ordinal),
    route: { provider: String(row.provider), model: String(row.model) },
    state: row.state as ModelRequestCall['state'], queuedAt: Number(row.queued_at),
    dispatchedAt: row.dispatched_at === null ? null : Number(row.dispatched_at),
    closedAt: row.closed_at === null ? null : Number(row.closed_at),
    outcome: row.outcome === null ? null : String(row.outcome),
    queueWaitMs: row.queue_wait_ms === null ? null : Number(row.queue_wait_ms),
    wallTimeMs: row.wall_time_ms === null ? null : Number(row.wall_time_ms),
  }
}

function duration(start: number, end: number): number | null {
  const elapsed = end - start
  return Number.isSafeInteger(elapsed) && elapsed >= 0 ? elapsed : null
}

function key(identity: ModelRequestCallIdentity): string { return JSON.stringify([identity.requestKey, identity.ordinal]) }

function readCall(reader: SqlReader, identity: ModelRequestCallIdentity): SqlRow | undefined {
  return reader.get('SELECT * FROM model_request_call WHERE request_key = ? AND ordinal = ?', identity.requestKey, identity.ordinal)
}

/** SQLite owns FIFO and capacity across workspaces and manager instances. No transaction spans a wait. */
export function createModelRequestCalls(deps: ModelRequestCallsDeps): ModelRequestCalls {
  const clock = deps.clock ?? systemClock
  const caps = new Map(Object.entries(deps.providerConcurrency ?? {}))
  for (const [provider, cap] of caps) {
    if (!provider.trim() || !Number.isSafeInteger(cap) || cap < 1) throw new TypeError('provider concurrency requires nonempty providers and positive safe integers')
  }
  const queued = new Map<string, ModelRequestCallIdentity>()
  const cancelled = new Set<string>()
  const active = new Set<string>()
  const abortListeners = new Map<string, (() => void)[]>()
  let stopped = false

  function store(): MyWorkStore {
    const current = deps.store()
    if (current === undefined) throw new Error('model request call store unavailable')
    return current
  }

  function cleanup(identity: ModelRequestCallIdentity): void {
    const id = key(identity)
    queued.delete(id)
    for (const dispose of abortListeners.get(id) ?? []) dispose()
    abortListeners.delete(id)
  }

  function cancelQueued(identity: ModelRequestCallIdentity): void {
    const id = key(identity)
    cancelled.add(id)
    try {
      const now = clock.now()
      store().transaction(tx => {
        const row = readCall(tx, identity)
        if (row?.state !== 'queued') return
        tx.run(`UPDATE model_request_call SET state = 'closed', closed_at = ?, outcome = 'not-dispatched', queue_wait_ms = ?
          WHERE request_key = ? AND ordinal = ? AND state = 'queued'`,
        now, duration(Number(row.queued_at), now), identity.requestKey, identity.ordinal)
      })
      cancelled.delete(id)
    } catch {
      // Keep local cancellation while the unchanged durable row awaits recovery.
    } finally {
      cleanup(identity)
    }
  }

  function listen(identity: ModelRequestCallIdentity, signal?: AbortSignal): void {
    if (signal === undefined) return
    const abort = (): void => { cancelQueued(identity) }
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    const id = key(identity)
    const listeners = abortListeners.get(id) ?? []
    listeners.push(() => signal.removeEventListener('abort', abort))
    abortListeners.set(id, listeners)
  }

  return {
    queue(input) {
      if (stopped) throw new Error('model request call admission closed by shutdown')
      if (!input.requestKey || !input.route.provider?.trim() || !input.route.model?.trim()) throw new TypeError('model request call requires request key and actual provider/model route')
      const identity = store().transaction(tx => {
        const ordinal = Number(tx.get('SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal FROM model_request_call WHERE request_key = ?', input.requestKey)?.ordinal)
        if (!Number.isSafeInteger(ordinal)) throw new Error('model request call ordinal overflow')
        tx.run(`INSERT INTO model_request_call (request_key, ordinal, provider, model, state, queued_at)
          VALUES (?, ?, ?, ?, 'queued', ?)`, input.requestKey, ordinal, input.route.provider, input.route.model, clock.now())
        return Object.freeze({ requestKey: input.requestKey, ordinal })
      })
      queued.set(key(identity), identity)
      listen(identity, input.signal)
      return identity
    },

    async acquire(identity, signal) {
      if (stopped) { cancelQueued(identity); throw new Error('model request call admission closed by shutdown') }
      listen(identity, signal)
      try {
        for (;;) {
          if (stopped) throw new Error('model request call admission closed by shutdown')
          if (signal?.aborted || cancelled.has(key(identity))) throw new Error('model request call cancelled')
          const call = store().transaction(tx => {
            const row = readCall(tx, identity)
            if (row === undefined || row.state !== 'queued') throw new Error('model request call is closed, cancelled, or already dispatched')
            const first = tx.get("SELECT call_id FROM model_request_call WHERE provider = ? AND state = 'queued' ORDER BY call_id LIMIT 1", String(row.provider))
            if (Number(first?.call_id) !== Number(row.call_id)) return undefined
            const occupied = Number(tx.get("SELECT COUNT(*) AS n FROM model_request_call WHERE provider = ? AND state IN ('active', 'unknown')", String(row.provider))?.n)
            const cap = caps.get(String(row.provider))
            if (cap !== undefined && occupied >= cap) return undefined
            const pending = callFromRow(row)
            deps.validateDispatch(tx, pending)
            if (signal?.aborted || cancelled.has(key(identity))) throw new Error('model request call cancelled')
            const now = clock.now()
            tx.run(`UPDATE model_request_call SET state = 'active', dispatched_at = ?, queue_wait_ms = ?, peak_concurrency = ?
              WHERE request_key = ? AND ordinal = ? AND state = 'queued'`,
            now, duration(pending.queuedAt, now), occupied + 1, identity.requestKey, identity.ordinal)
            return { ...pending, state: 'active' as const, dispatchedAt: now, queueWaitMs: duration(pending.queuedAt, now) }
          })
          if (call !== undefined) {
            active.add(key(identity))
            cleanup(identity)
            return call
          }
          // Polling also observes releases committed by another controller instance.
          await new Promise<void>(resolve => setTimeout(resolve, 10))
        }
      } catch (error) {
        cancelQueued(identity)
        throw error
      }
    },

    close(identity, outcome = 'completed') {
      try {
        const now = clock.now()
        store().transaction(tx => {
          const row = readCall(tx, identity)
          if (row === undefined || row.state === 'closed') return
          const dispatched = row.dispatched_at === null || outcome === 'not-dispatched' ? null : Number(row.dispatched_at)
          tx.run(`UPDATE model_request_call SET state = 'closed', closed_at = ?, outcome = ?,
            queue_wait_ms = ?, wall_time_ms = ?, dispatched_at = ?, peak_concurrency = ?
            WHERE request_key = ? AND ordinal = ? AND state <> 'closed'`,
          now, dispatched === null ? 'not-dispatched' : outcome,
          dispatched === null ? duration(Number(row.queued_at), now) : row.queue_wait_ms ?? null,
          dispatched === null ? null : duration(dispatched, now), dispatched,
          dispatched === null ? 0 : row.peak_concurrency ?? 0, identity.requestKey, identity.ordinal)
        })
      } finally {
        active.delete(key(identity))
        cancelled.delete(key(identity))
        cleanup(identity)
      }
    },

    recover(proof = {}) {
      store().transaction(tx => {
        for (const row of tx.all("SELECT * FROM model_request_call WHERE state <> 'closed' ORDER BY call_id")) {
          const call = callFromRow(row)
          const id = key(call)
          if (call.state === 'queued') {
            if (!queued.has(id)) tx.run("UPDATE model_request_call SET state = 'closed', closed_at = ?, outcome = 'not-dispatched' WHERE call_id = ?", clock.now(), row.call_id ?? null)
            continue
          }
          const complete = proof.isComplete?.(call) === true
          const quiescent = proof.isQuiescent?.(call) === true
          if (complete || quiescent) {
            // Recovery proves capacity is free, but does not invent the stream's finish time.
            tx.run("UPDATE model_request_call SET state = 'closed', outcome = ?, wall_time_ms = NULL WHERE call_id = ?", complete ? 'recovered-complete' : 'recovered-quiescent', row.call_id ?? null)
            active.delete(id)
          } else if (!active.has(id)) {
            tx.run("UPDATE model_request_call SET state = 'unknown', wall_time_ms = NULL WHERE call_id = ?", row.call_id ?? null)
          }
        }
      })
      cancelled.clear()
    },

    shutdown() {
      stopped = true
      for (const identity of [...queued.values()]) cancelQueued(identity)
    },

    diagnostics() {
      try {
        const rows = store().read(reader => reader.all(`SELECT provider,
          SUM(state = 'active') AS active, SUM(state = 'queued') AS queued, SUM(state = 'unknown') AS unknown,
          MAX(peak_concurrency) AS peak, SUM(dispatched_at IS NOT NULL AND wall_time_ms IS NULL) AS incomplete
          FROM model_request_call GROUP BY provider ORDER BY provider`))
        const quota = store().read(reader => reader.get(`SELECT
          COALESCE(SUM(outcome IN ('error:QUOTA', 'error:ACCOUNT_QUOTA')), 0) AS failures,
          MAX(CASE WHEN outcome IN ('error:QUOTA', 'error:ACCOUNT_QUOTA') THEN closed_at END) AS last_at
          FROM model_request_call`))
        const byProvider = new Map(rows.map(row => [String(row.provider), row]))
        const providers = [...new Set([...caps.keys(), ...byProvider.keys()])].sort().map(provider => {
          const row = byProvider.get(provider)
          const configured = caps.get(provider) ?? null
          return { provider, configured, enforced: configured !== null,
            active: Number(row?.active ?? 0), queued: Number(row?.queued ?? 0), unknown: Number(row?.unknown ?? 0),
            peakConcurrency: Number(row?.peak ?? 0), wallTimeComplete: Number(row?.incomplete ?? 0) === 0 }
        })
        const lastQuota = quota?.last_at === null || quota?.last_at === undefined ? undefined : Number(quota.last_at)
        return {
          available: true,
          providers,
          wallTimeComplete: providers.every(provider => provider.wallTimeComplete),
          quotaFailures: Number(quota?.failures ?? 0),
          ...(lastQuota === undefined ? {} : { lastQuotaFailureAt: lastQuota }),
        }
      } catch {
        return { available: false, providers: [], wallTimeComplete: false, quotaFailures: 0 }
      }
    },
  }
}
