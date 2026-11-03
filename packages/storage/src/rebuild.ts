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
 *
 * The order is only safe for a shape it can see whole, so anything else is
 * refused before the first statement, never half-rebuilt: a child that is
 * itself referenced (dropping it would fire that table's `ON DELETE` actions,
 * whose effect a foreign-key check cannot see afterwards), a table that
 * references itself, a view or another table's trigger naming the table, a
 * rewrite that changes the columns or adds generated ones (rows are copied by
 * position), and a scaffolding name already taken. An `AUTOINCREMENT` high-water
 * mark is carried over, so a rebuilt table never hands out an id twice.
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

/** A rebuild this helper refuses, before or instead of changing anything. */
function refused(table: string, reason: string, details: Readonly<Record<string, unknown>> = {}): StorageError {
  return new StorageError('migration-failed', `dsh-mywork: the rebuild of "${table}" is refused: ${reason}`, {
    details: { table, ...details },
  })
}

/** A quoted SQL identifier. */
function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/** A name as a literal regular-expression fragment. */
function literal(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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

/** Tables whose foreign keys point at `table`, itself included when it references itself. */
function referencesTo(executor: SqlExecutor, table: string): readonly string[] {
  return executor.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .map(row => String(row.name))
    .filter(name => executor.all(`PRAGMA foreign_key_list(${quoted(name)})`).some(key => key.table === table))
}

/** The columns of a table in order, and whether each is hidden or generated. */
function columnsOf(executor: SqlExecutor, table: string): readonly { readonly name: string; readonly hidden: boolean }[] {
  return executor.all(`PRAGMA table_xinfo(${quoted(table)})`)
    .map(column => Object.freeze({ name: String(column.name), hidden: Number(column.hidden) !== 0 }))
}

/**
 * Refuse a shape the rebuild order cannot carry: a scaffolding name in use, a
 * self-reference, a child referenced in turn, or a view or another table's
 * trigger that names the table.
 */
function requireRebuildable(executor: SqlExecutor, table: string, children: readonly string[], scaffolding: readonly string[]): void {
  const taken = scaffolding.filter(name => executor.get('SELECT 1 AS taken FROM sqlite_master WHERE name = ?', name) !== undefined)
  if (taken.length > 0) throw refused(table, 'its scaffolding names are taken', { taken })
  if (referencesTo(executor, table).includes(table)) throw refused(table, 'it references itself')
  for (const child of children) {
    const referencedBy = referencesTo(executor, child)
    if (referencedBy.length > 0) throw refused(table, `its child "${child}" is referenced in turn`, { child, referencedBy })
  }
  const mention = new RegExp(`(^|[^A-Za-z0-9_$])(["\`[]?)${literal(table)}(["\`\\]]?)([^A-Za-z0-9_$]|$)`, 'i')
  const naming = executor.all(
    "SELECT type, name, sql FROM sqlite_master WHERE (type = 'view' OR (type = 'trigger' AND tbl_name <> ?)) AND sql IS NOT NULL ORDER BY name",
    table,
  ).filter(row => mention.test(String(row.sql)))
  if (naming.length > 0) {
    throw refused(table, "a view or another table's trigger names it", {
      naming: naming.map(row => `${String(row.type)} ${String(row.name)}`),
    })
  }
}

/** Replace the table name of a `CREATE TABLE` statement. */
function renamed(sql: string, from: string, to: string): string {
  const pattern = new RegExp(`^(\\s*CREATE\\s+TABLE\\s+)("?)${literal(from)}\\2(\\s*\\()`, 'i')
  if (!pattern.test(sql)) {
    throw new StorageError('migration-failed', `dsh-mywork: the definition of "${from}" does not start as a CREATE TABLE of it`, {
      details: { table: from },
    })
  }
  return sql.replace(pattern, (_match, head: string, _quote: string, open: string) => `${head}${quoted(to)}${open}`)
}

/**
 * Rebuild one table, keeping its rows, its indexes, its triggers and every
 * child table that references it.
 * @param executor - the migration's statement surface.
 * @param rebuild - the table and the change to its definition.
 * @throws {StorageError} `migration-failed` when the table is absent, the rewrite
 *   changes nothing or changes the columns, the shape is one the order cannot
 *   carry, or the result fails the foreign-key check.
 */
export function rebuildTable(executor: SqlExecutor, rebuild: TableRebuild): void {
  const { table } = rebuild
  const before = storedSql(executor, 'table', table)
  const after = rebuild.rewrite(before)
  if (after === before) {
    throw new StorageError('migration-failed', `dsh-mywork: the rebuild of "${table}" changes nothing`, { details: { table } })
  }
  const next = `${table}__rebuild`
  const childNames = referencesTo(executor, table).filter(name => name !== table)
  requireRebuildable(executor, table, childNames, [next, ...childNames.map(child => `${child}__hold`)])
  const ownDependents = dependentsOf(executor, table)
  const children = childNames.map(child => Object.freeze({
    name: child,
    sql: storedSql(executor, 'table', child),
    dependents: dependentsOf(executor, child),
    hold: `${child}__hold`,
  }))
  const mark = executor.get("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'") === undefined
    ? undefined
    : executor.get('SELECT seq FROM sqlite_sequence WHERE name = ?', table)?.seq

  executor.exec(renamed(after, table, next))
  const columns = columnsOf(executor, table).map(column => column.name)
  const rebuilt = columnsOf(executor, next)
  if (rebuilt.some(column => column.hidden) || rebuilt.map(column => column.name).join('\0') !== columns.join('\0')) {
    throw refused(table, 'the rewrite changes its columns', { before: columns, after: rebuilt.map(column => column.name) })
  }
  executor.exec(`INSERT INTO ${quoted(next)} SELECT * FROM ${quoted(table)}`)
  for (const child of children) {
    executor.exec(`CREATE TABLE ${quoted(child.hold)} AS SELECT * FROM ${quoted(child.name)}`)
    executor.exec(`DROP TABLE ${quoted(child.name)}`)
  }
  executor.exec(`DROP TABLE ${quoted(table)}`)
  executor.exec(`ALTER TABLE ${quoted(next)} RENAME TO ${quoted(table)}`)
  if (typeof mark === 'number' || typeof mark === 'bigint') {
    // The copy left the sequence at the highest surviving id; the old mark may be higher.
    executor.exec(`UPDATE sqlite_sequence SET seq = MAX(seq, ${String(mark)}) WHERE name = '${table.replaceAll("'", "''")}'`)
  }
  for (const sql of ownDependents) executor.exec(sql)
  for (const child of children) {
    executor.exec(child.sql)
    executor.exec(`INSERT INTO ${quoted(child.name)} SELECT * FROM ${quoted(child.hold)}`)
    executor.exec(`DROP TABLE ${quoted(child.hold)}`)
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
