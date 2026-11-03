/**
 * Native Memory (architecture §23.8, §45).
 *
 * Three §23.8 providers:
 *
 * - {@link createNativeMemoryProvider} — the process-local store MyWork keeps
 *   its own retained memory in, and the reference implementation the fabric's
 *   acceptance checks run against.
 * - {@link createSqliteMemoryProvider} — the same semantics over MyWork's SQLite
 *   store, for memory that has to outlive the process; its schema is
 *   {@link createMemoryRecordMigration}, numbered by the controller's allocator.
 * - {@link createDisabledMemoryProvider} — the provider that keeps nothing, so a
 *   deployment can *name* a scope that has no memory backend instead of leaving
 *   it unrouted.
 *
 * Neither decides anything: routing, the §23.4 lifecycle, deduplication, and
 * trust live in `@dsh-mywork/core`'s Memory Fabric (§23.9), so a second backend
 * bound through the same routes cannot behave differently from these two.
 * @module @dsh-mywork/memory-native
 */

export {
  DEFAULT_NATIVE_PROVIDER,
  createNativeMemoryProvider,
  type NativeMemoryOptions,
  type NativeMemoryProvider,
} from './native.ts'
export {
  DEFAULT_SQLITE_PROVIDER,
  createSqliteMemoryProvider,
  type SqliteMemoryOptions,
  type SqliteMemoryProvider,
} from './store-provider.ts'
export {
  MEMORY_ALLOCATION_KEY,
  MEMORY_RECORD_FORMAT,
  MEMORY_RECORD_TABLE,
  MEMORY_REVISION_TABLE,
  MEMORY_SCHEMA_NAME,
  MEMORY_SEQUENCE_TABLE,
  createMemoryRecordMigration,
} from './schema.ts'
export {
  DEFAULT_DISABLED_PROVIDER,
  DISABLED_MEMORY_REASON,
  createDisabledMemoryProvider,
  type DisabledMemoryOptions,
} from './disabled.ts'
