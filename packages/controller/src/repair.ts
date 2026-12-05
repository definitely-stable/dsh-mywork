/**
 * T17 safe projection repair: dry-run diff -> explicit commit over derived
 * board state and WAL checkpointing without ever mutating authoritative tables
 * or deleting unresolved operations.
 * @module
 */

import { BOARD_ZONES, TASK_STATES, type OperationMeta, type Result } from '@dsh-mywork/contracts'
import { MyWorkError, defineOperationMeta, fail, ok } from '@dsh-mywork/core'
import { walCheckpointPassive, type MyWorkStore, type SqlReader, type WalCheckpointResult } from '@dsh-mywork/storage'

import { createBoardPersistence, type BoardPersistence } from './board-store.ts'
import { inspectSchema } from './schema-witness.ts'

/** Inputs accepted by {@link repairDerivedProjections}. */
export interface ProjectionRepairOptions {
  /** Open controller store; absent fails closed with `ADAPTER_UNAVAILABLE`. */
  readonly store: MyWorkStore | undefined
  /** Registry book carrying the allocator versions, when available. */
  readonly registry?: MyWorkStore
  /** Derived board persistence; constructed over `store` when omitted. */
  readonly boardPersistence?: BoardPersistence
  /** Retention boundary for pruning finished `board_operation` rows. */
  readonly beforeTimestamp: number
  /** When true (default), computes the diff without mutating any table. */
  readonly dryRun?: boolean
  /** Operation metadata stamped on the result envelope. */
  readonly meta?: OperationMeta
}

/** Structured dry-run diff and commit report from {@link repairDerivedProjections}. */
export interface ProjectionRepairReport {
  readonly schemaVersion: number
  readonly dryRun: boolean
  readonly applied: boolean
  readonly finishedOpsPrunable: number
  readonly finishedOpsPruned: number
  readonly unresolvedOpsPreserved: number
  readonly corruptPlacementsFound: number
  readonly corruptPlacementsRemoved: number
  /** Present only on commit; a dry run performs no checkpoint. */
  readonly walCheckpoint?: WalCheckpointResult
}

function tableExists(reader: SqlReader, name: string): boolean {
  return reader.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined
}

function isStoreClosedError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'store-closed'
}

function hasKnownSchema(store: MyWorkStore, registry?: MyWorkStore): boolean {
  return inspectSchema(store, registry).known
}

const VALID_ZONE_LIST = BOARD_ZONES.map(z => `'${z}'`).join(', ')
const VALID_STATE_LIST = TASK_STATES.map(s => `'${s}'`).join(', ')
const CORRUPT_PLACEMENT_WHERE = `zone NOT IN (${VALID_ZONE_LIST}) OR exact_state NOT IN (${VALID_STATE_LIST})`

/**
 * Inspect or commit derived-projection repairs (`board_operation` terminal
 * pruning past `beforeTimestamp`, removal of unreadable `board_placement` rows,
 * and non-blocking passive WAL checkpoint). Fails closed on closed stores or
 * unrecognized schemas; never mutates authoritative history tables.
 */
export function repairDerivedProjections(options: ProjectionRepairOptions): Result<ProjectionRepairReport> {
  const { store, beforeTimestamp } = options
  const dryRun = options.dryRun !== false
  const meta = options.meta ?? defineOperationMeta({ operationId: 'projection-repair', correlationId: 'projection-repair' })
  if (store === undefined) {
    return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: controller store is not open'), meta)
  }
  if (!Number.isSafeInteger(beforeTimestamp) || beforeTimestamp < 0) {
    return fail(new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: beforeTimestamp must be a non-negative integer', {
      details: { reason: 'invalid-cutoff' },
    }), meta)
  }
  let knownSchema: boolean
  try {
    knownSchema = hasKnownSchema(store, options.registry)
  } catch (error) {
    return fail(
      new MyWorkError(
        'ADAPTER_UNAVAILABLE',
        isStoreClosedError(error)
          ? 'dsh-mywork: controller store is closed'
          : 'dsh-mywork: the schema journal could not be read; repair is refused',
        { details: { reason: isStoreClosedError(error) ? 'store-closed' : 'schema-read-failed' } },
      ),
      meta,
    )
  }
  if (!knownSchema) {
    return fail(new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: unknown schema entries present in store', {
      details: { reason: 'unknown-schema', schemaVersion: store.schemaVersion },
    }), meta)
  }

  try {
    const persistence = options.boardPersistence ?? createBoardPersistence(store)
  const snapshot = store.read(reader => {
    const hasOps = tableExists(reader, 'board_operation')
    const hasPlacements = tableExists(reader, 'board_placement')
    const finishedOpsPrunable = hasOps ? persistence.countPrunableOperations(beforeTimestamp) : 0
    const corruptPlacementsFound = hasPlacements
      ? Number(reader.get(`SELECT COUNT(*) AS count FROM board_placement WHERE ${CORRUPT_PLACEMENT_WHERE}`)?.count ?? 0)
      : 0
    return { hasOps, hasPlacements, finishedOpsPrunable, corruptPlacementsFound }
  })
  const unresolvedOpsPreserved = snapshot.hasOps
    ? persistence.unresolvedOperations(Number.MAX_SAFE_INTEGER, { limit: 1000 }).length
    : 0

  if (dryRun) {
    return ok(Object.freeze({
      schemaVersion: store.schemaVersion,
      dryRun: true,
      applied: false,
      finishedOpsPrunable: snapshot.finishedOpsPrunable,
      finishedOpsPruned: 0,
      unresolvedOpsPreserved,
      corruptPlacementsFound: snapshot.corruptPlacementsFound,
      corruptPlacementsRemoved: 0,
    }), meta)
  }

  const finishedOpsPruned = snapshot.hasOps ? persistence.pruneOperations(beforeTimestamp) : 0
  const corruptPlacementsRemoved = snapshot.hasPlacements
    ? store.transaction(tx => tx.run(`DELETE FROM board_placement WHERE ${CORRUPT_PLACEMENT_WHERE}`))
    : 0
  const unresolvedAfter = snapshot.hasOps
    ? persistence.unresolvedOperations(Number.MAX_SAFE_INTEGER, { limit: 1000 }).length
    : 0
  const walCheckpoint = store.read(reader => walCheckpointPassive(reader))

  return ok(Object.freeze({
    schemaVersion: store.schemaVersion,
    dryRun: false,
    applied: true,
    finishedOpsPrunable: snapshot.finishedOpsPrunable,
    finishedOpsPruned,
    unresolvedOpsPreserved: unresolvedAfter,
    corruptPlacementsFound: snapshot.corruptPlacementsFound,
    corruptPlacementsRemoved,
    walCheckpoint,
  }), meta)
  } catch (error) {
    return fail(
      new MyWorkError(
        isStoreClosedError(error) ? 'ADAPTER_UNAVAILABLE' : 'CONTRACT_MISMATCH',
        isStoreClosedError(error)
          ? 'dsh-mywork: the controller store closed during projection repair'
          : 'dsh-mywork: projection repair could not complete; no report is claimed',
        { details: { reason: isStoreClosedError(error) ? 'store-closed' : 'repair-failed' } },
      ),
      meta,
    )
  }
}

