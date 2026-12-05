/**
 * Read the controller lease without opening the store or running migrations.
 *
 * The operator CLI must decide whether a live writer holds the state before it
 * takes any write path. `openStore()` always runs migrations and the allocator
 * writes the registry book, so the guard needs a read-only connection of its own.
 * @module
 */

import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

import { StorageError } from './errors.ts'

/** One lease row as stored in `controller_lease`. */
export interface StoredControllerLease {
  readonly scopeId: string
  readonly instanceId: string
  readonly processId: number
  readonly epoch: number
  readonly heartbeatAt: number
  readonly leaseUntil: number
}

/**
 * Read the newest controller lease directly from `controller.sqlite`.
 * @param path - absolute path of the controller database.
 * @returns the lease row, or `undefined` when the file/table/row is absent.
 * @throws {StorageError} `state-unreadable` when an existing database cannot be read.
 */
export function readControllerLease(path: string): StoredControllerLease | undefined {
  if (!existsSync(path)) return undefined
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(path, { readOnly: true })
    const table = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get('controller_lease')
    if (table === undefined) return undefined
    const row = database.prepare(
      'SELECT scope_id, instance_id, process_id, epoch, heartbeat_at, lease_until FROM controller_lease ORDER BY lease_until DESC LIMIT 1',
    ).get() as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return Object.freeze({
      scopeId: String(row['scope_id']),
      instanceId: String(row['instance_id']),
      processId: Number(row['process_id']),
      epoch: Number(row['epoch']),
      heartbeatAt: Number(row['heartbeat_at']),
      leaseUntil: Number(row['lease_until']),
    })
  } catch (error) {
    throw new StorageError(
      'state-unreadable',
      'dsh-mywork: the controller lease could not be read; refusing to guess whether a writer is active',
      { details: { path }, cause: error },
    )
  } finally {
    try { database?.close() } catch { /* already closed */ }
  }
}
