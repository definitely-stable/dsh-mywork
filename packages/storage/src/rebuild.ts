/**
 * Rebuild one table under a changed definition, inside a migration.
 *
 * SQLite cannot alter a CHECK constraint in place, so a migration that widens
 * one recreates the table. Inside the migration's transaction foreign keys stay
 * on (`PRAGMA foreign_keys` cannot change there), which rules out the usual
 * rename-and-copy: renaming a parent rewrites its children's `REFERENCES`, and
 * dropping it orphans their rows. The order below never leaves a reference
 * dangling:
 *
 * 1. the new table is built beside the old one and filled from it;
 * 2. every child table's rows move to a holding table without constraints, and
 *    the child — with its indexes and triggers — is dropped;
 * 3. the old table is dropped and the new one takes its name;
 * 4. the table's own indexes and triggers are replayed, then each child is
 *    recreated from its **own stored definition**, refilled — each row checked
 *    against the rebuilt parent — and its indexes and triggers replayed.
 *
 * Definitions are read back from `sqlite_master` rather than restated, so the
 * rebuilt schema is the old one with exactly the change `rewrite` made. A
 * foreign-key check over the result must come back empty, or the migration
 * throws and the transaction keeps the previous schema.
 * @module
 */

import { StorageError } from './errors.ts'
import type { SqlExecutor } from './sql.ts'

/** What to rebuild, and how its definition changes. */
export interface TableRebuild {
  /** The table. */
  readonly table: string
  /**
   * The new `CREATE TABLE` statement from the stored one. It must name the same
   * table and keep the columns in the same order; a rewrite that changes nothing
   * is refused, because a rebuild that changes nothing is a mistake.
   */
  readonly rewrite: (sql: string) => string
}

/** The stored statement of one schema object. */
function storedSql(executor: SqlExecutor, type: string, name: string): string {
  const row = executor.get('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?', type, name)
  if (row === undefined || typeof row.sql !== 'string') {
    throw new StorageError('migration-failed', `dsh-mywork: no ${type} "${name}" to rebuild`, { details: { type, name } })
  }
  return row.sql
}

/** The indexes and triggers a table carries, as stored, in creation order. */
function dependentsOf(executor: SqlExecutor, table: string): readonly string[] {
  return executor.all(
    "SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY rowid",
    table,
  ).map(row => String(row.sql))
}

/** Tables whose foreign keys point at `table`. */
function childrenOf(executor: SqlExecutor, table: string): readonly string[] {
  return executor.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .map(row => String(row.name))
    .filter(name => name !== table)
    .filter(name => executor.all(`PRAGMA foreign_key_list("${name}")`).some(key => key.table === table))
}

/** Replace the table name of a `CREATE TABLE` statement. */
function renamed(sql: string, from: string, to: string): string {
  const pattern = new RegExp(`^(\\s*CREATE\\s+TABLE\\s+)("?)${from}\\2(\\s*\\()`, 'i')
  if (!pattern.test(sql)) {
    throw new StorageError('migration-failed', `dsh-mywork: the definition of "${from}" does not start as a CREATE TABLE of it`, {
      details: { table: from },
    })
  }
  return sql.replace(pattern, `$1"${to}"$3`)
}

/**
 * Rebuild one table, keeping its rows, its indexes, its triggers and every
 * child table that references it.
 * @param executor - the migration's statement surface.
 * @param rebuild - the table and the change to its definition.
 * @throws {StorageError} `migration-failed` when the table is absent, the rewrite
 *   changes nothing, or the result fails the foreign-key check.
 */
export function rebuildTable(executor: SqlExecutor, rebuild: TableRebuild): void {
  const { table } = rebuild
  const before = storedSql(executor, 'table', table)
  const after = rebuild.rewrite(before)
  if (after === before) {
    throw new StorageError('migration-failed', `dsh-mywork: the rebuild of "${table}" changes nothing`, { details: { table } })
  }
  const next = `${table}__rebuild`
  const ownDependents = dependentsOf(executor, table)
  const children = childrenOf(executor, table).map(child => Object.freeze({
    name: child,
    sql: storedSql(executor, 'table', child),
    dependents: dependentsOf(executor, child),
    hold: `${child}__hold`,
  }))

  executor.exec(renamed(after, table, next))
  executor.exec(`INSERT INTO "${next}" SELECT * FROM "${table}"`)
  for (const child of children) {
    executor.exec(`CREATE TABLE "${child.hold}" AS SELECT * FROM "${child.name}"`)
    executor.exec(`DROP TABLE "${child.name}"`)
  }
  executor.exec(`DROP TABLE "${table}"`)
  executor.exec(`ALTER TABLE "${next}" RENAME TO "${table}"`)
  for (const sql of ownDependents) executor.exec(sql)
  for (const child of children) {
    executor.exec(child.sql)
    executor.exec(`INSERT INTO "${child.name}" SELECT * FROM "${child.hold}"`)
    executor.exec(`DROP TABLE "${child.hold}"`)
    for (const sql of child.dependents) executor.exec(sql)
  }
  const broken = executor.all('PRAGMA foreign_key_check')
  if (broken.length > 0) {
    throw new StorageError('migration-failed', `dsh-mywork: the rebuild of "${table}" left ${broken.length} broken reference(s)`, {
      details: { table, broken: broken.slice(0, 5) },
    })
  }
}

/**
 * Replace exactly one occurrence of `from` in a stored definition.
 * @param sql - the stored statement.
 * @param from - the text to replace; it must occur once.
 * @param to - its replacement.
 * @throws {StorageError} `migration-failed` when `from` occurs zero or several times.
 */
export function replaceOnce(sql: string, from: string, to: string): string {
  const first = sql.indexOf(from)
  if (first === -1 || sql.indexOf(from, first + from.length) !== -1) {
    throw new StorageError('migration-failed', 'dsh-mywork: the stored definition is not the one this migration was written for', {
      details: { expected: from, occurrences: first === -1 ? 0 : 2 },
    })
  }
  return `${sql.slice(0, first)}${to}${sql.slice(first + from.length)}`
}
