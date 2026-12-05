/**
 * Schema witness shared by repair and doctor (T17).
 *
 * One place knows how a journal row is checked against this build's base and
 * allocated migrations. Repair uses it to fail closed on an unrecognized
 * schema; doctor uses it to report what is applied, missing or unknown without
 * duplicating the lists.
 * @module
 */

import type { MyWorkStore, SqlReader } from '@dsh-mywork/storage'

import {
  ALLOCATED_MIGRATION_JOURNAL_KEYS,
  KNOWN_ALLOCATED_MIGRATION_NAMES,
  MYWORK_DATABASE_MIGRATIONS,
} from './app.ts'

/** What one store's journal says about this build. */
export interface SchemaWitness {
  /** True when every journal row is known to this build and the stamp agrees. */
  readonly known: boolean
  /** `PRAGMA user_version` of the store. */
  readonly version: number
  /** Journal rows read. */
  readonly applied: number
  /** Highest version present in the journal, or 0 for an empty journal. */
  readonly highest: number
  /** Journal rows this build does not know, as `version:name`. */
  readonly unknown: readonly string[]
  /** Base or allocated names this build expects but the journal does not carry. */
  readonly missing: readonly string[]
  /** Allocation rows in the registry book, when the book was supplied. */
  readonly allocations: number
  /** Allocation-book inconsistencies that can be stated without guessing a mapping. */
  readonly allocationMismatch: readonly string[]
}

const BASE_BY_VERSION = new Map(MYWORK_DATABASE_MIGRATIONS.map(migration => [migration.version, migration.name]))
const BASE_NAMES = new Set(MYWORK_DATABASE_MIGRATIONS.map(migration => migration.name))
const MAX_BASE_VERSION = MYWORK_DATABASE_MIGRATIONS.reduce((max, migration) => Math.max(max, migration.version), 0)

function tableExists(reader: SqlReader, name: string): boolean {
  return reader.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined
}

/**
 * Inspect one controller store's migration journal, optionally against the
 * registry book that allocated the tail versions.
 * @param store - open controller store.
 * @param allocator - open registry store carrying `migration_allocations`.
 */
export function inspectSchema(store: MyWorkStore, allocator?: MyWorkStore): SchemaWitness {
  const version = store.schemaVersion
  const rows = store.read(reader => {
    if (!tableExists(reader, 'schema_migrations')) return []
    return reader.all('SELECT version, name FROM schema_migrations ORDER BY version')
  })
  const appliedNames = new Set<string>()
  const unknown: string[] = []
  let highest = 0
  for (const row of rows) {
    const rowVersion = Number(row['version'])
    const name = String(row['name'])
    appliedNames.add(name)
    if (rowVersion > highest) highest = rowVersion
    if (rowVersion <= MAX_BASE_VERSION) {
      if (BASE_BY_VERSION.get(rowVersion) !== name) unknown.push(`${rowVersion}:${name}`)
    } else if (!KNOWN_ALLOCATED_MIGRATION_NAMES.has(name)) {
      unknown.push(`${rowVersion}:${name}`)
    }
  }
  const missing: string[] = []
  for (const name of BASE_NAMES) {
    if (!appliedNames.has(name)) missing.push(name)
  }
  for (const name of KNOWN_ALLOCATED_MIGRATION_NAMES) {
    if (!appliedNames.has(name)) missing.push(name)
  }
  let allocations = 0
  const allocationMismatch: string[] = []
  if (allocator !== undefined) {
    try {
      const book = allocator.read(reader => {
        if (!tableExists(reader, 'migration_allocations')) return []
        return reader.all('SELECT key, version FROM migration_allocations')
      })
      allocations = book.length
      const versionByKey = new Map(book.map(row => [String(row['key']), Number(row['version'])]))
      const allocatedInJournal = rows.filter(row => Number(row['version']) > MAX_BASE_VERSION).length
      if (allocatedInJournal > 0 && allocations === 0) {
        allocationMismatch.push('allocations: journal carries allocated versions but the registry book is empty')
      } else if (allocations < allocatedInJournal) {
        allocationMismatch.push(`allocations: book has ${allocations}, journal carries ${allocatedInJournal}`)
      }
      for (const row of rows) {
        const rowVersion = Number(row['version'])
        if (rowVersion <= MAX_BASE_VERSION) continue
        const name = String(row['name'])
        const key = ALLOCATED_MIGRATION_JOURNAL_KEYS.get(name)
        if (key === undefined) continue
        const allocated = versionByKey.get(key)
        if (allocated === undefined) {
          allocationMismatch.push(`allocations: "${name}" has no book row for key "${key}"`)
        } else if (allocated !== rowVersion) {
          allocationMismatch.push(`allocations: "${name}" is journal ${rowVersion}, book ${allocated}`)
        }
      }
    } catch {
      allocationMismatch.push('allocations: registry book is not readable')
    }
  }
  const known = unknown.length === 0
    && allocationMismatch.length === 0
    && (version === 0 ? rows.length === 0 : rows.length > 0 && highest === version)
  return Object.freeze({
    known,
    version,
    applied: rows.length,
    highest,
    unknown: Object.freeze(unknown),
    missing: Object.freeze(missing),
    allocations,
    allocationMismatch: Object.freeze(allocationMismatch),
  })
}
