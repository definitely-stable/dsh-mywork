/**
 * T17 operator store access for the local CLI.
 *
 * Read commands open a coherent snapshot in a private temporary directory, so a
 * dry run never opens the live store with migrations or writes an allocation.
 * Write commands open the live store in exactly the order `apply()` uses, after
 * the CLI has checked the controller lease and written a coherent backup.
 * @module
 */

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import {
  coherentSqliteBackup,
  openStore,
  readControllerLease,
  readMigrationJournal,
  readSqliteRuntime,
  resolveMyWorkLayout,
  stateDatabasePath,
  type CoherentBackupResult,
  type Migration,
  type MyWorkLayout,
  type MyWorkStore,
} from '@dsh-mywork/storage'

import {
  MYWORK_DATABASE_MIGRATIONS,
  adoptedAllocations,
  myworkDatabaseMigrations,
} from './app.ts'
import { createMigrationAllocator } from './migration-allocator.ts'

/** How the operator store was opened. */
export type OperatorStoreMode = 'live' | 'snapshot'

/** Inputs accepted by {@link openOperatorStores}. */
export interface OpenOperatorStoresOptions {
  /** Explicit DSH home; defaults to `DSH_HOME` / `~/.dsh`. */
  readonly dshHome?: string
  /** `snapshot` is read-only by construction; `live` is for an explicit commit. */
  readonly mode: OperatorStoreMode
  /** Parent directory for the snapshot; defaults to the OS temporary directory. */
  readonly snapshotRoot?: string
}

/** One open operator store pair. */
export interface OperatorStores {
  readonly layout: MyWorkLayout
  readonly mode: OperatorStoreMode
  readonly registry: MyWorkStore
  readonly store: MyWorkStore
  /** True when the pair lives in a private snapshot copy. */
  readonly temporary: boolean
  close(): void
}

/** One lease row read from `controller.sqlite`. */
export interface LiveLease {
  readonly scopeId: string
  readonly instanceId: string
  readonly processId: number
  readonly epoch: number
  readonly heartbeatAt: number
  readonly leaseUntil: number
}

/** Result of a coherent two-database operator backup. */
export interface OperatorBackup {
  readonly directory: string
  readonly registry: CoherentBackupResult
  readonly controller: CoherentBackupResult
  readonly manifestPath: string
  readonly manifestSha256: string
  readonly createdAt: number
}

/** A typed refusal the CLI can print without leaking a path or stack. */
export class OperatorStoreError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'OperatorStoreError'
    this.code = code
  }
}

function layoutOf(dshHome: string | undefined): MyWorkLayout {
  return resolveMyWorkLayout(dshHome === undefined ? {} : { dshHome })
}

async function openPair(registryPath: string, controllerPath: string): Promise<{ registry: MyWorkStore; store: MyWorkStore }> {
  const journal = readMigrationJournal(controllerPath)
  const registry = await openStoreAt(registryPath, MYWORK_DATABASE_MIGRATIONS)
  try {
    const allocator = createMigrationAllocator(registry, { adopt: adoptedAllocations(journal) })
    const store = await openStoreAt(controllerPath, myworkDatabaseMigrations(allocator))
    return { registry, store }
  } catch (error) {
    registry.close()
    throw error
  }
}

async function openStoreAt(path: string, migrations: readonly Migration[]): Promise<MyWorkStore> {
  return openStore({ path, migrations })
}

/**
 * Open the two state databases for one operator command.
 * @param options - home, mode and optional snapshot parent.
 * @throws {OperatorStoreError} `snapshot-unavailable` or `store-unavailable`.
 */
export async function openOperatorStores(options: OpenOperatorStoresOptions): Promise<OperatorStores> {
  const layout = layoutOf(options.dshHome)
  if (options.mode === 'live') {
    try {
      const pair = await openPair(stateDatabasePath(layout, 'registry'), stateDatabasePath(layout, 'controller'))
      return Object.freeze({
        layout,
        mode: 'live',
        registry: pair.registry,
        store: pair.store,
        temporary: false,
        close: () => {
          try { pair.store.close() } finally { pair.registry.close() }
        },
      })
    } catch (error) {
      throw new OperatorStoreError('store-unavailable', 'the live MyWork state could not be opened for this command')
    }
  }

  let temporary: string
  try {
    temporary = mkdtempSync(join(options.snapshotRoot ?? tmpdir(), 'dsh-mywork-ops-'))
  } catch {
    throw new OperatorStoreError('snapshot-unavailable', 'a temporary snapshot directory could not be created')
  }
  try {
    const registrySource = stateDatabasePath(layout, 'registry')
    const controllerSource = stateDatabasePath(layout, 'controller')
    if (!existsSync(registrySource) || !existsSync(controllerSource)) {
      throw new OperatorStoreError('store-unavailable', 'the MyWork state databases are not present in this home')
    }
    for (const database of ['registry', 'controller'] as const) {
      const source = stateDatabasePath(layout, database)
      const destination = join(temporary, `${database}.sqlite`)
      await coherentSqliteBackup({ path: source }, destination)
    }
    const pair = await openPair(join(temporary, 'registry.sqlite'), join(temporary, 'controller.sqlite'))
    return Object.freeze({
      layout,
      mode: 'snapshot',
      registry: pair.registry,
      store: pair.store,
      temporary: true,
      close: () => {
        try { pair.store.close() } catch { /* already closed */ }
        try { pair.registry.close() } catch { /* already closed */ }
        try { rmSync(temporary, { recursive: true, force: true }) } catch { /* best effort */ }
      },
    })
  } catch (error) {
    try { rmSync(temporary, { recursive: true, force: true }) } catch { /* best effort */ }
    if (error instanceof OperatorStoreError) throw error
    throw new OperatorStoreError('snapshot-unavailable', 'the MyWork snapshot could not be opened')
  }
}

/**
 * Read the newest controller lease without opening or migrating the database.
 * @param dshHome - explicit DSH home.
 * @returns the lease row, or `undefined` when no lease table/row exists.
 */
export function readLiveLease(dshHome?: string): LiveLease | undefined {
  const layout = layoutOf(dshHome)
  // The controller's lifecycle writes the lease into the registry database
  // (`app.ts` composes `createLeaseStore(registry)`); reading the controller
  // database would report "no writer" while a live controller holds it.
  const path = stateDatabasePath(layout, 'registry')
  try {
    const lease = readControllerLease(path)
    return lease === undefined ? undefined : Object.freeze({ ...lease })
  } catch {
    throw new OperatorStoreError('lease-unreadable', 'the controller lease could not be read; refusing to guess whether a writer is active')
  }
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * Write a coherent copy of both state databases plus a manifest into a new,
 * empty directory. Never overwrites an existing file.
 * @param options - home, destination directory and optional clock.
 * @throws {OperatorStoreError} `backup-exists` or `backup-failed`.
 */
export async function backupOperatorState(options: {
  readonly dshHome?: string
  readonly backupDir: string
  readonly now?: number
}): Promise<OperatorBackup> {
  const layout = layoutOf(options.dshHome)
  const directory = options.backupDir
  if (typeof directory !== 'string' || directory.trim() === '') {
    throw new OperatorStoreError('backup-required', 'a backup directory is required')
  }
  mkdirSync(directory, { recursive: true })
  if (readdirSync(directory).length > 0) {
    throw new OperatorStoreError('backup-exists', 'the backup directory is not empty')
  }
  try {
    const registryPath = stateDatabasePath(layout, 'registry')
    const controllerPath = stateDatabasePath(layout, 'controller')
    if (!existsSync(controllerPath)) {
      throw new OperatorStoreError('backup-failed', 'the controller database does not exist')
    }
    const registry = await coherentSqliteBackup({ path: registryPath }, join(directory, 'registry.sqlite'))
    const controller = await coherentSqliteBackup({ path: controllerPath }, join(directory, 'controller.sqlite'))
    const createdAt = options.now ?? Date.now()
    const manifest = {
      schema: 'mywork.operator-backup.v1',
      createdAt,
      runtime: readSqliteRuntime(),
      databases: [
        { name: basename(registry.path), byteSize: registry.byteSize, sha256: sha256File(registry.path) },
        { name: basename(controller.path), byteSize: controller.byteSize, sha256: sha256File(controller.path) },
      ],
    }
    const manifestPath = join(directory, 'backup.json')
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    return Object.freeze({
      directory,
      registry,
      controller,
      manifestPath,
      manifestSha256: sha256File(manifestPath),
      createdAt,
    })
  } catch (error) {
    if (error instanceof OperatorStoreError) throw error
    throw new OperatorStoreError('backup-failed', 'the operator backup could not be written')
  }
}

/** Size of one state database, or `undefined` when it does not exist. */
export function stateDatabaseSize(dshHome: string | undefined, database: 'registry' | 'controller'): number | undefined {
  const layout = layoutOf(dshHome)
  const path = stateDatabasePath(layout, database)
  try {
    return statSync(path).size
  } catch {
    return undefined
  }
}
