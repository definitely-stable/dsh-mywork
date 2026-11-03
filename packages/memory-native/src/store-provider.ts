/**
 * The durable memory provider (§23.8, T06): the native provider's semantics over
 * MyWork's SQLite store, so retained memory survives a restart.
 *
 * It is as dumb as the process-local one — routing, the §23.4 lifecycle,
 * deduplication and trust stay in the fabric — and it shares that provider's
 * rules through `record.ts`: a record's content is immutable, and a write may
 * only create it, reinforce it, or publish a changed lifecycle state.
 *
 * Two more things outlive the process here, because a restarted fabric would
 * otherwise collide with what the store already holds:
 *
 * - {@link SqliteMemoryProvider.nextId} continues the provider's record
 *   sequence, for the fabric's `nextId` option;
 * - {@link SqliteMemoryProvider.revisions} hands out §35 memory revisions from a
 *   table, for the fabric's `revisions` option, so a fingerprint keeps its
 *   revision and a new one never reuses a number.
 *
 * A store that cannot be read is `ADAPTER_UNAVAILABLE`; a row written in another
 * record format is `CONTRACT_MISMATCH`.
 * @module
 */

import {
  MEMORY_KINDS,
  MEMORY_SCOPE_TYPES,
  memoryScopeKey,
  memoryScopeWithin,
  memoryValidAt,
  type ClockPort,
  type EpochMs,
  type MemoryCapabilities,
  type MemoryHealth,
  type MemoryId,
  type MemoryKind,
  type MemoryProviderPort,
  type MemoryProviderRecallOutcome,
  type MemoryProviderRecallRequest,
  type MemoryProviderReflectOutcome,
  type MemoryProviderReflectRequest,
  type MemoryProviderRetainOutcome,
  type MemoryProviderRetainRequest,
  type MemoryRecord,
  type MemoryRevisionRegistry,
  type Revision,
} from '@dsh-mywork/contracts'
import { MyWorkError } from '@dsh-mywork/core'
import type { MyWorkStore, SqlReader, SqlRow } from '@dsh-mywork/storage'

import {
  isCounter,
  requireRecord,
  requireScope,
  requireScopes,
  requireStoredRecord,
  requireText,
  sameContent,
  systemClock,
} from './record.ts'
import { MEMORY_RECORD_FORMAT, MEMORY_RECORD_TABLE, MEMORY_REVISION_TABLE, MEMORY_SEQUENCE_TABLE } from './schema.ts'

/** Provider id the SQLite provider answers under by default. */
export const DEFAULT_SQLITE_PROVIDER = 'native-sqlite'

/** Options accepted by {@link createSqliteMemoryProvider}. */
export interface SqliteMemoryOptions {
  /** The MyWork store that holds the memory tables. */
  readonly store: Pick<MyWorkStore, 'transaction' | 'read'>
  /** Provider id the fabric's routes name; also the partition of the tables. Default `native-sqlite`. */
  readonly provider?: string
  /** Scope families it declares (§37). Default: every family §23.2 lists. */
  readonly scopeTypes?: readonly string[]
  /** Kinds it declares (§37). Default: every kind §23.3 lists. */
  readonly kinds?: readonly MemoryKind[]
  /** Time source of `health`. Default: the system clock. */
  readonly clock?: ClockPort
}

/** The SQLite provider, with the durable sources the fabric is built with. */
export interface SqliteMemoryProvider extends MemoryProviderPort {
  /** Provider id the fabric's routes name. */
  readonly provider: string
  /** The next record id of this provider, continued across restarts: `mem-<provider>-<n>`. */
  nextId(): string
  /** §35 memory revisions, kept in the store. */
  readonly revisions: MemoryRevisionRegistry
}

/**
 * The record a row holds; a row of another format, or a document that is not a
 * {@link MemoryRecord} of this row's id, is refused, not guessed at.
 * @throws {MyWorkError} `CONTRACT_MISMATCH` for every row that does not hold one.
 */
function recordOf(row: SqlRow): MemoryRecord {
  const id = String(row.memory_id)
  if (row.format !== MEMORY_RECORD_FORMAT) {
    throw new MyWorkError(
      'CONTRACT_MISMATCH',
      `dsh-mywork: memory "${id}" is stored as "${String(row.format)}", not ${MEMORY_RECORD_FORMAT}`,
      { details: { id, format: String(row.format), expected: MEMORY_RECORD_FORMAT } },
    )
  }
  let record: MemoryRecord
  try {
    record = requireStoredRecord(JSON.parse(String(row.document)))
  } catch (error) {
    throw new MyWorkError(
      'CONTRACT_MISMATCH',
      `dsh-mywork: memory "${id}" is not stored as a memory record: ${error instanceof Error ? error.message : String(error)}`,
      { details: { id, format: MEMORY_RECORD_FORMAT, reason: 'record-unreadable' } },
    )
  }
  if (record.id !== id) {
    throw new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: the row of memory "${id}" holds memory "${record.id}"`, {
      details: { id, held: record.id, reason: 'record-id-mismatch' },
    })
  }
  return Object.freeze(record)
}

/** Order records by id, as the native provider does. */
function byId(left: MemoryRecord, right: MemoryRecord): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/**
 * Run a store access and report a store that cannot answer as an outage. A
 * domain refusal or a malformed request passes through as it was thrown.
 */
function guarded<T>(what: string, body: () => T): T {
  try {
    return body()
  } catch (error) {
    if (error instanceof MyWorkError || error instanceof TypeError) throw error
    throw new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: the memory store could not ${what}`, {
      details: { cause: error instanceof Error ? error.message : String(error) },
    })
  }
}

/**
 * Create the durable memory provider over one MyWork store.
 * @param options - the store, the provider id, and the declared surface.
 * @throws {TypeError} when the options are malformed.
 */
export function createSqliteMemoryProvider(options: SqliteMemoryOptions): SqliteMemoryProvider {
  const store = options?.store
  if (store === undefined || typeof store.transaction !== 'function' || typeof store.read !== 'function') {
    throw new TypeError('dsh-mywork: the SQLite memory provider needs a store')
  }
  const provider = options.provider ?? DEFAULT_SQLITE_PROVIDER
  requireText(provider, 'a memory provider id')
  const scopeTypes = Object.freeze([...(options.scopeTypes ?? MEMORY_SCOPE_TYPES)])
  const kinds = Object.freeze([...(options.kinds ?? MEMORY_KINDS)])
  const clock = options.clock ?? systemClock()

  const rowOf = (reader: SqlReader, id: MemoryId): SqlRow | undefined =>
    reader.get(`SELECT * FROM ${MEMORY_RECORD_TABLE} WHERE provider = ? AND memory_id = ?`, provider, id)

  async function retain(request: MemoryProviderRetainRequest): Promise<MemoryProviderRetainOutcome> {
    const record = requireRecord(request?.record)
    const mode = request?.mode
    if (mode !== 'create' && mode !== 'reinforce' && mode !== 'replace') {
      throw new TypeError(`dsh-mywork: "${String(mode)}" is not a memory write mode`)
    }
    return guarded('write the record', () => store.transaction(tx => {
      const row = rowOf(tx, record.id)
      const write = (insert: boolean): void => {
        const values = [
          memoryScopeKey(record.scope),
          record.kind,
          record.status,
          record.fingerprint,
          record.contentHash,
          record.retainedAt,
          MEMORY_RECORD_FORMAT,
          JSON.stringify(record),
        ] as const
        if (insert) {
          tx.run(
            `INSERT INTO ${MEMORY_RECORD_TABLE}
               (scope_key, kind, status, fingerprint, content_hash, retained_at, format, document, provider, memory_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ...values,
            provider,
            record.id,
          )
        } else {
          tx.run(
            `UPDATE ${MEMORY_RECORD_TABLE}
               SET scope_key = ?, kind = ?, status = ?, fingerprint = ?, content_hash = ?, retained_at = ?, format = ?, document = ?
             WHERE provider = ? AND memory_id = ?`,
            ...values,
            provider,
            record.id,
          )
        }
      }
      if (row === undefined) {
        if (mode === 'replace') {
          // A replace of something the store does not hold would invent a
          // record's history: the fabric only replaces a record it read.
          throw new MyWorkError('TASK_CONFLICT', `dsh-mywork: the memory store holds no memory "${record.id}" to replace`, {
            details: { id: record.id, mode },
          })
        }
        write(true)
        return Object.freeze({ record: Object.freeze({ ...record }), created: true })
      }
      const held = recordOf(row)
      if (!sameContent(held, record)) {
        // §23.4 Supersede: revised content is a new record that names the old one.
        throw new MyWorkError(
          'TASK_CONFLICT',
          `dsh-mywork: memory "${record.id}" holds other content; revised memory is a new record that supersedes it`,
          {
            details: {
              id: record.id,
              heldHash: held.contentHash,
              incomingHash: record.contentHash,
              heldFingerprint: held.fingerprint,
              incomingFingerprint: record.fingerprint,
            },
          },
        )
      }
      if (mode === 'create') {
        if (held.fingerprint !== record.fingerprint) {
          throw new MyWorkError('TASK_CONFLICT', `dsh-mywork: memory "${record.id}" already exists with another identity`, {
            details: { id: record.id },
          })
        }
        return Object.freeze({ record: held, created: false })
      }
      write(false)
      return Object.freeze({ record: Object.freeze({ ...record }), created: false })
    }))
  }

  async function recall(request: MemoryProviderRecallRequest): Promise<MemoryProviderRecallOutcome> {
    const scopes = requireScopes(request?.scopes, request?.ids)
    const ids = request?.ids
    const wanted = request?.kinds
    if (wanted !== undefined && !Array.isArray(wanted)) {
      throw new TypeError('dsh-mywork: memory kinds must be an array')
    }
    const limit = request?.limit
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
      throw new TypeError('dsh-mywork: a memory provider limit must be a non-negative integer')
    }
    const records = guarded('read the records', () => store.read(reader => {
      if (ids === undefined) return reader.all(`SELECT * FROM ${MEMORY_RECORD_TABLE} WHERE provider = ?`, provider)
      if (ids.length === 0) {
        // Nothing is asked for, but a store without the table is still an outage,
        // not an empty memory: the statement is prepared, so a missing table throws.
        reader.get(`SELECT 1 FROM ${MEMORY_RECORD_TABLE} LIMIT 0`)
        return []
      }
      return reader.all(
        `SELECT * FROM ${MEMORY_RECORD_TABLE} WHERE provider = ? AND memory_id IN (${ids.map(() => '?').join(', ')})`,
        provider,
        ...ids,
      )
    }).map(recordOf))
    const found = records
      .filter(record => ids !== undefined || memoryScopeWithin(record.scope, scopes))
      .filter(record => wanted === undefined || wanted.includes(record.kind))
      .sort(byId)
    return Object.freeze({ records: Object.freeze(limit === undefined ? found : found.slice(0, limit)) })
  }

  async function reflect(request: MemoryProviderReflectRequest): Promise<MemoryProviderReflectOutcome> {
    const scope = requireScope(request?.scope)
    const nowMs = request?.nowMs
    if (!isCounter(nowMs)) throw new TypeError('dsh-mywork: a reflection needs epoch milliseconds')
    const wanted = request.kinds
    const held = guarded('read the records', () => store.read(reader => reader.all(
      `SELECT * FROM ${MEMORY_RECORD_TABLE} WHERE provider = ? AND scope_key = ?`,
      provider,
      memoryScopeKey(scope),
    )).map(recordOf))
      .filter(record => wanted === undefined || wanted.includes(record.kind))
      .sort(byId)
    const active = held.filter(record => record.status === 'active' && memoryValidAt(record.validity, nowMs))
    const text = [
      `${held.length} record(s) for scope ${memoryScopeKey(scope)}; ${active.length} active at ${nowMs}`,
      ...active.map(record => `- [${record.kind}] ${record.statement}`),
    ].join('\n')
    return Object.freeze({ scope, records: Object.freeze(held), text, observedAt: nowMs })
  }

  async function resolve(ref: MemoryId): Promise<MemoryRecord> {
    requireText(ref, 'a memory id')
    return guarded('read the record', () => {
      const row = store.read(reader => rowOf(reader, ref))
      if (row === undefined) {
        throw new MyWorkError('TASK_CONFLICT', `dsh-mywork: the memory store holds no memory "${ref}"`, {
          details: { id: ref },
        })
      }
      return recordOf(row)
    })
  }

  async function capabilities(): Promise<MemoryCapabilities> {
    return Object.freeze({ reflect: true, resolve: true, scopeTypes, kinds })
  }

  async function health(): Promise<MemoryHealth> {
    const checkedAt = clock.now() as EpochMs
    try {
      // Every table the provider reads or writes: a store missing any one of them
      // would fail a call that health had just reported as available.
      store.read(reader => {
        for (const table of [MEMORY_RECORD_TABLE, MEMORY_SEQUENCE_TABLE, MEMORY_REVISION_TABLE]) {
          reader.get(`SELECT 1 AS present FROM ${table} LIMIT 1`)
        }
      })
      return Object.freeze({ available: true, checkedAt })
    } catch (error) {
      return Object.freeze({
        available: false,
        reason: 'store-unavailable',
        detail: error instanceof Error ? error.message : String(error),
        checkedAt,
      })
    }
  }

  function nextId(): string {
    const ordinal = guarded('mint a record id', () => store.transaction(tx => {
      const row = tx.get(
        `INSERT INTO ${MEMORY_SEQUENCE_TABLE} (provider, next) VALUES (?, 2)
         ON CONFLICT(provider) DO UPDATE SET next = next + 1
         RETURNING next - 1 AS minted`,
        provider,
      )
      return Number(row?.minted)
    }))
    return `mem-${provider}-${ordinal}`
  }

  const revisions: MemoryRevisionRegistry = Object.freeze({
    revisionOf(fingerprint: string): Revision {
      requireText(fingerprint, 'a memory fingerprint')
      return guarded('mint a memory revision', () => store.transaction(tx => {
        const held = tx.get(`SELECT revision FROM ${MEMORY_REVISION_TABLE} WHERE fingerprint = ?`, fingerprint)
        if (held !== undefined) return Number(held.revision)
        const row = tx.get(
          `INSERT INTO ${MEMORY_REVISION_TABLE} (fingerprint, revision)
           VALUES (?, (SELECT COALESCE(MAX(revision), 0) + 1 FROM ${MEMORY_REVISION_TABLE}))
           RETURNING revision`,
          fingerprint,
        )
        return Number(row?.revision)
      }))
    },
    size: (): number => guarded('count memory revisions', () =>
      Number(store.read(reader => reader.get(`SELECT COUNT(*) AS n FROM ${MEMORY_REVISION_TABLE}`))?.n ?? 0)),
  })

  return Object.freeze({ provider, capabilities, retain, recall, reflect, resolve, health, nextId, revisions })
}
