/**
 * The durable authority of the declared teams (§13.4 identities, §14 pools and
 * roles, §16.2/§16.4 workspace configuration).
 *
 * This module owns two things and nothing else: the read of the `team_workspace`
 * and `team_agent` rows created by `./team-state-schema.ts`, and the mapping of
 * one row into the scheduler-facing value its contract states. It performs no
 * I/O beyond that read — no model, no provider, no catalog, no clock — and it
 * derives no field: every value it returns was stored in the row.
 *
 * Three rules are implemented here rather than left to the callers:
 *
 * - **An empty table is `[]`.** "Nobody declared a workspace" is a fact about
 *   the deployment, and it is a different fact from "the source is not
 *   composed" — which the scheduler source reports as `state-unavailable`
 *   (`./scheduler-sources.ts`), never as an empty list.
 * - **A row is returned whole or the read refuses.** The columns are `NOT NULL`
 *   for every required field, and a stored document whose shape contradicts the
 *   contract, or contradicts the other documents in the same row, raises a
 *   typed `ControllerRuntimeError('state-unavailable')` naming the row and the
 *   field. Nothing is filled in with `[]`, `0`, `false`, or a default policy:
 *   a declaration that cannot be read faithfully is not a declaration with
 *   defaults, and a scheduler must never decide against an invented one.
 * - **Every call returns a fresh, frozen snapshot.** The caller cannot reach the
 *   store's state through the value it was given, and a later call cannot mutate
 *   a snapshot an earlier caller already holds.
 *
 * Three states a caller has to tell apart, and this module keeps them apart:
 * the source is **not composed** (the scheduler source answers
 * `state-unavailable` with `details.source`), the declarations are **not there**
 * (`[]`, an honest empty table), and the state **cannot be read right now**
 * (`state-unavailable` with `details.reason`, described below).
 *
 * ## The read path and its price
 *
 * The read goes through `MyWorkStore.read` (R-56), the store's lock-free
 * statement surface: the statements run on the store's own connection **outside**
 * any transaction, so reading these tables issues no `BEGIN`, takes no write
 * lock, and on WAL neither blocks a writer nor waits for one. A read taken while
 * a store transaction is already open runs on that transaction's connection
 * rather than being refused, and the surface carries `get` and `all` only, so
 * this module cannot write through it even by mistake.
 *
 * The price of no transaction is consistency *across* statements: each statement
 * is its own implicit read transaction. This module reads one table per call, in
 * one statement, so both reads are single consistent statements — and that is
 * the shape a caller must keep if it ever adds a second statement to one read.
 *
 * The failure is honest and observable: a read the store refuses or cannot serve
 * becomes a typed `ControllerRuntimeError('state-unavailable')` whose
 * `details.reason` is `'store-closed'` (the store is gone), `'read-failed'` (the
 * store refused for any other reason, including a busy database), or
 * `'transaction-conflict'` — which the default surface can no longer produce and
 * which remains for a caller that installs an executor opening a transaction
 * where one is already open, such as the store's own `transaction`. A tick sees
 * "the state cannot be read right now" instead of a raw
 * `node:sqlite`/`StorageError` surfacing in the scheduler, and the original
 * error travels as `cause`.
 *
 * A caller that wants another surface — a fixture, a future read-only handle —
 * installs it through {@link TeamStateStoreOptions.executor}; this module keeps
 * no second read mechanism of its own.
 *
 * A contract field that is optional (`agentIds`, `limits`, `scheduling`) is a
 * nullable column: `NULL` means the declarer stated nothing, and the field is
 * **absent** from the returned value. It is never read back as `[]` or `{}`,
 * which would claim the declarer stated an empty roster or an empty limit set.
 *
 * This slice composes the read; it does not compose the writer. A deployment
 * that has declared no team reads `[]`, and the tables stay empty until the
 * slice that owns declaring a team writes them — the scheduler is not armed by
 * this root, so nothing depends on a declaration existing yet.
 * @module
 */

import {
  AGENT_BLUEPRINT_FIELDS,
  AGENT_INSTANCE_STATES,
  BUDGET_LIMIT_NAMES,
  BUDGET_LIMIT_SCOPES,
  HARNESS_POLICIES,
  IDENTITY_FIELDS,
  IDENTITY_RUNTIME_FIELDS,
  LEARNING_POLICY_FIELDS,
  MODEL_POLICY_FIELDS,
  PERMISSIONS,
  REASONING_EFFORTS,
  ROLE_CONTRACT_FIELDS,
  ROLE_FIELDS,
  ROLE_STRATEGY_FIELDS,
  SKILL_POLICY_FIELDS,
  type AgentBlueprint,
  type AgentIdentity,
  type BudgetAmount,
  type BudgetConsumption,
  type BudgetLedger,
  type BudgetLimitName,
  type BudgetLimits,
  type BudgetScope,
  type LearningPolicy,
  type ModelPolicy,
  type PoolLimits,
  type Role,
  type RoleContract,
  type RoleLimits,
  type RoleStrategy,
  type SchedulerAgent,
  type SchedulerWorkspaceState,
  type SkillPolicy,
  type WorkspaceLimits,
  type WorkspaceSchedulingLimits,
} from '@dsh-mywork/contracts'
import type { MyWorkStore, SqlReader, SqlRow } from '@dsh-mywork/storage'

import { ControllerRuntimeError } from './errors.ts'
import {
  TEAM_AGENT_FIELDS,
  TEAM_AGENT_TABLE,
  TEAM_WORKSPACE_FIELDS,
  TEAM_WORKSPACE_TABLE,
} from './team-state-schema.ts'

/** The declared teams, as the scheduler projection reads them. */
export interface TeamStateStore {
  /** Declared workspaces, in a stable order by `workspaceId`. */
  workspaces(): readonly SchedulerWorkspaceState[]
  /** Declared durable identities, in a stable order by `identity.id`. */
  agents(): readonly SchedulerAgent[]
}

/** Inputs of {@link createTeamStateStore} beyond the open store. */
export interface TeamStateStoreOptions {
  /**
   * Statement surface the reads run through; defaults to `db.read`.
   *
   * The default is the store's lock-free read surface (R-56): the statements run
   * on the store's own connection **outside** any transaction, so a read takes
   * no write lock and, on WAL, neither blocks a writer nor waits for one — and a
   * read taken inside an open store transaction runs on that transaction's
   * connection instead of being refused. The surface carries `get` and `all`
   * only, so a reader cannot write.
   *
   * A caller may install another read surface: an earlier build's
   * `(body) => store.transaction(body)` still works and is the one way to reach
   * the `transaction-conflict` refusal this module reports. A test can drive the
   * reader over a fixture without opening a database. It must not change *which*
   * rows are read: it is the same SQL.
   */
  readonly executor?: <T>(body: (reader: SqlReader) => T) => T
}

/**
 * Build the reader of the declared teams over an open state store.
 * @param db - the open store whose tables hold the declarations.
 * @param options - optional statement surface; see {@link TeamStateStoreOptions}.
 * @returns the store; both reads run their own SQL statement.
 * @throws {TypeError} when `db` is not an open store.
 */
export function createTeamStateStore(db: MyWorkStore, options: TeamStateStoreOptions = {}): TeamStateStore {
  if (db === null || typeof db !== 'object' || typeof db.read !== 'function') {
    throw new TypeError('dsh-mywork: the team-state store needs an open MyWork store')
  }
  const provided = options.executor
  if (provided !== undefined && typeof provided !== 'function') {
    throw new TypeError('dsh-mywork: the team-state store needs an executor that runs a statement body')
  }
  const executor: <T>(body: (reader: SqlReader) => T) => T = provided ?? (body => db.read(body))

  return Object.freeze({
    workspaces(): readonly SchedulerWorkspaceState[] {
      return readTable(executor, WORKSPACE_DECLARATIONS)
    },

    agents(): readonly SchedulerAgent[] {
      return readTable(executor, AGENT_DECLARATIONS)
    },
  })
}

/** One declaration table: the columns this build reads and the reader for them. */
interface DeclarationTable<T> {
  /** Name reported in a refusal; one of the projection's source names. */
  readonly source: 'workspaces' | 'agents'
  /** Table the declarations live in. */
  readonly table: string
  /** Columns selected, in stored order. */
  readonly columns: readonly string[]
  /** Key the rows are ordered by; the contract's stable identity order. */
  readonly orderBy: string
  /** Map one stored row into the scheduler-facing value. */
  readonly read: (row: SqlRow) => T
}

/** The declared workspaces, keyed and ordered by `workspace_id`. */
const WORKSPACE_DECLARATIONS: DeclarationTable<SchedulerWorkspaceState> = Object.freeze({
  source: 'workspaces',
  table: TEAM_WORKSPACE_TABLE,
  columns: TEAM_WORKSPACE_FIELDS,
  orderBy: 'workspace_id',
  read: workspaceFromRow,
})

/** The declared identities, keyed and ordered by `agent_id`. */
const AGENT_DECLARATIONS: DeclarationTable<SchedulerAgent> = Object.freeze({
  source: 'agents',
  table: TEAM_AGENT_TABLE,
  columns: TEAM_AGENT_FIELDS,
  orderBy: 'agent_id',
  read: agentFromRow,
})

/**
 * Read one declaration table.
 *
 * `ORDER BY` on the primary key is the stable order the contracts ask for, and
 * it is SQLite's own byte order on the key text: two reads of one database
 * return the same order, whatever order the rows were written in.
 *
 * Only the read itself is wrapped: a store that refuses the read (closed store,
 * a busy or broken database, or an installed executor that opens a transaction
 * where one is already open) becomes the typed `state-unavailable` below.
 * Reading a row happens after, so a declaration this build cannot read
 * faithfully keeps its own refusal, with the row and the field it names.
 */
function readTable<T>(
  executor: <U>(body: (reader: SqlReader) => U) => U,
  table: DeclarationTable<T>,
): readonly T[] {
  const sql = `SELECT ${table.columns.join(', ')} FROM ${table.table} ORDER BY ${table.orderBy} ASC`
  let rows: SqlRow[]
  try {
    rows = executor(reader => reader.all(sql))
  } catch (error) {
    throw unreadable(table.source, readFailureReason(error), error)
  }
  return deepFreeze(rows.map(row => table.read(row)))
}

/**
 * Why the durable team state could not be read right now.
 *
 * A closed vocabulary of three, because a caller has three different things to
 * do: retry the read later (`transaction-conflict`, `read-failed`) or stop
 * reading a store that is gone (`store-closed`). An open vocabulary would push
 * the store's internal reason codes into the scheduler.
 *
 * `transaction-conflict` is what an *installed* executor produces when it opens
 * a transaction where one is already open; the default surface
 * (`MyWorkStore.read`) cannot produce it, because it opens no transaction.
 */
type TeamStateReadFailure = 'transaction-conflict' | 'store-closed' | 'read-failed'

/** The store's own codes this module names; everything else is `read-failed`. */
const NAMED_READ_FAILURES: readonly string[] = Object.freeze(['transaction-conflict', 'store-closed'])

/**
 * The reason to report for one failed read.
 *
 * The store's code is read structurally rather than through an `instanceof`,
 * because the controller's manifest does not depend on the storage package at
 * runtime — importing its error class as a value would be a dependency this
 * package does not declare.
 */
function readFailureReason(cause: unknown): TeamStateReadFailure {
  if (cause === null || typeof cause !== 'object') return 'read-failed'
  const code = (cause as { readonly code?: unknown }).code
  if (typeof code !== 'string' || !NAMED_READ_FAILURES.includes(code)) return 'read-failed'
  return code as TeamStateReadFailure
}

/**
 * The typed refusal for a state that cannot be read right now.
 *
 * It is `state-unavailable` for the same reason the row-level refusals are: a
 * source exists, and no truthful snapshot can be read from it. The difference
 * is where the truth is missing — here the store would not serve the read, and
 * `details.reason` says which of the three situations it is.
 */
function unreadable(
  source: RowRef['source'],
  reason: TeamStateReadFailure,
  cause: unknown,
): ControllerRuntimeError {
  const detail = reason === 'transaction-conflict'
    ? 'the installed statement surface opened a transaction where one is already open, and store transactions do not nest'
    : reason === 'store-closed'
      ? 'the state store is closed'
      : 'the state store refused or could not serve the read'
  return new ControllerRuntimeError(
    'state-unavailable',
    `dsh-mywork: the durable ${source} declarations cannot be read right now: ${detail}`,
    {
      details: Object.freeze({ source, reason }),
      ...(cause === undefined ? {} : { cause }),
    },
  )
}

/**
 * Own every object in one snapshot.
 *
 * The builders below already create fresh, frozen values, so this is the
 * guarantee restated at the boundary: a caller that receives a snapshot cannot
 * write through it, whenever a builder is added or changed.
 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry)
    Object.freeze(value)
  }
  return value
}

/** Which declaration a refusal is about, so the failure names the row. */
interface RowRef {
  /** The projection source the row belongs to. */
  readonly source: 'workspaces' | 'agents'
  /** The row's key, or its raw value when even the key is unreadable. */
  readonly id: string
}

/**
 * Refuse to hand out a declaration that cannot be read faithfully.
 *
 * The code is `state-unavailable` because that is exactly what happened: one
 * authoritative source exists but no truthful snapshot can be read from it. The
 * row is deliberately **not** skipped — skipping would report a corrupted
 * declaration as "nobody declared this", which is the false-empty state this
 * module exists to prevent.
 */
function refuse(at: RowRef, path: string, detail: string, cause?: unknown): never {
  throw new ControllerRuntimeError(
    'state-unavailable',
    `dsh-mywork: the durable ${at.source} declaration "${at.id}" cannot be read: ${path} ${detail}`,
    {
      details: Object.freeze({ source: at.source, id: at.id, field: path }),
      ...(cause === undefined ? {} : { cause }),
    },
  )
}

/** A short, non-secret description of a value for a refusal message. */
function describe(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'nothing'
  if (typeof value === 'string') {
    return value.length > 60 ? `"${value.slice(0, 57)}…"` : `"${value}"`
  }
  if (typeof value === 'object') return Array.isArray(value) ? 'an array' : 'an object'
  return String(value)
}

/** The row's own key, for a refusal that has to name a row whose key may be broken. */
function rowRef(source: RowRef['source'], key: unknown): RowRef {
  return Object.freeze({
    source,
    id: typeof key === 'string' && key.trim() !== '' ? key : describe(key),
  })
}

/** A non-empty string. */
function requireText(value: unknown, at: RowRef, path: string): string {
  if (typeof value === 'string' && value.trim() !== '') return value
  refuse(at, path, `must be a non-empty string, received ${describe(value)}`)
}

/** A whole number of things: a count, a revision, a pool size. */
function requireCount(value: unknown, at: RowRef, path: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  refuse(at, path, `must be a non-negative whole number, received ${describe(value)}`)
}

/** A number a limit may hold, including a fractional weight. */
function requireAmount(value: unknown, at: RowRef, path: string): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  refuse(at, path, `must be a finite, non-negative number, received ${describe(value)}`)
}

/** A stored boolean, which a STRICT table holds as `0` or `1`. */
function requireStoredFlag(value: unknown, at: RowRef, path: string): boolean {
  if (value === 0 || value === 1) return value === 1
  refuse(at, path, `must be stored as 0 or 1, received ${describe(value)}`)
}

/** One member of a closed vocabulary. */
function requireOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  at: RowRef,
  path: string,
): T {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T
  refuse(at, path, `must be one of ${allowed.join(', ')}, received ${describe(value)}`)
}

/** A JSON column, parsed. */
function requireDocument(value: unknown, at: RowRef, path: string): unknown {
  if (typeof value !== 'string') {
    refuse(at, path, `must be a JSON document stored as text, received ${describe(value)}`)
  }
  try {
    return JSON.parse(value) as unknown
  } catch (error) {
    refuse(at, path, 'is not a JSON document this build can parse', error)
  }
}

/**
 * A JSON object.
 *
 * A parsed JSON document is a plain object whose own names are its fields, so
 * the closed-shape check below reads own names only: there are no inherited
 * enumerable names for `JSON.parse` to produce.
 */
function requireObject(value: unknown, at: RowRef, path: string, what: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    refuse(at, path, `must be ${what} stored as a JSON object, received ${describe(value)}`)
  }
  return value as Record<string, unknown>
}

/**
 * Refuse a field the shape does not declare.
 *
 * The shapes are closed for the same reason `@dsh-mywork/core` closes them: a
 * field spelled `maxWorker` would otherwise read as "nothing declared" and the
 * ceiling it meant to state would not exist.
 */
function requireClosed(record: Record<string, unknown>, fields: readonly string[], at: RowRef, path: string, what: string): void {
  for (const name of Object.getOwnPropertyNames(record)) {
    if (!fields.includes(name)) {
      refuse(at, `${path}.${name}`, `is not a field of ${what}, and ${what} is a closed shape`)
    }
  }
}

/** Parse one JSON column and read it as a closed shape. */
function requireDocumentShape(
  value: unknown,
  fields: readonly string[],
  at: RowRef,
  path: string,
  what: string,
): Record<string, unknown> {
  const record = requireObject(requireDocument(value, at, path), at, path, what)
  requireClosed(record, fields, at, path, what)
  return record
}

/** One array, with every entry read by `read`. */
function requireList<T>(
  value: unknown,
  at: RowRef,
  path: string,
  read: (entry: unknown, at: RowRef, path: string) => T,
): readonly T[] {
  if (!Array.isArray(value)) refuse(at, path, `must be an array, received ${describe(value)}`)
  return Object.freeze(value.map((entry, index) => read(entry, at, `${path}[${index}]`)))
}

/** An array of non-empty strings. */
function requireTextList(value: unknown, at: RowRef, path: string): readonly string[] {
  return requireList(value, at, path, (entry, ref, itemPath) => requireText(entry, ref, itemPath))
}

/** An array of members of a closed vocabulary. */
function requireEnumList<T extends string>(
  value: unknown,
  allowed: readonly T[],
  at: RowRef,
  path: string,
): readonly T[] {
  return requireList(value, at, path, (entry, ref, itemPath) => requireOneOf(entry, allowed, ref, itemPath))
}

/**
 * An object whose keys are names and whose values are read by `read`.
 *
 * `__proto__` is refused rather than copied: assigning it on a plain object
 * would rewrite the record's prototype instead of adding a field, so the entry
 * would silently disappear from the map.
 */
function requireMap<T>(
  value: unknown,
  at: RowRef,
  path: string,
  what: string,
  read: (entry: unknown, at: RowRef, path: string) => T,
): Readonly<Record<string, T>> {
  const record = requireObject(value, at, path, what)
  const built: Record<string, T> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (key === '__proto__') refuse(at, path, `must not declare the key "__proto__"`)
    built[key] = read(entry, at, `${path}.${key}`)
  }
  return Object.freeze(built)
}

/**
 * A JSON column the contract makes optional.
 *
 * `null` is "the declarer stated nothing" and yields `undefined`, so the field
 * is absent from the returned value. A column missing from the row altogether is
 * a schema this build cannot read, and that is refused rather than treated as
 * null.
 */
function optionalDocument<T>(
  value: unknown,
  at: RowRef,
  path: string,
  read: (document: unknown, at: RowRef, path: string) => T,
): T | undefined {
  if (value === null) return undefined
  if (value === undefined) refuse(at, path, 'is missing from the row this build reads')
  return read(requireDocument(value, at, path), at, path)
}

/** Closed shape of `PoolLimits` (§14). */
const POOL_LIMITS_FIELDS: readonly string[] = Object.freeze(['minActive', 'maxActive'])

/** Closed shape of `RoleLimits` (§14). */
const ROLE_LIMITS_FIELDS: readonly string[] = Object.freeze(['maxActive'])

/** Closed shape of `WorkspaceLimits` (§14). */
const WORKSPACE_LIMITS_FIELDS: readonly string[] = Object.freeze(['maxWorkers', 'maxReviewers'])

/** Closed shape of `WorkspaceSchedulingLimits` (§16.4). */
const SCHEDULING_LIMITS_FIELDS: readonly string[] = Object.freeze(['weight', 'maxWorkers'])

/** Closed shape of `BudgetLedger` (§30). */
const BUDGET_LEDGER_FIELDS: readonly string[] = Object.freeze(['scope', 'consumption'])

/** Closed shape of `BudgetConsumption` (§30, §53). */
const BUDGET_CONSUMPTION_FIELDS: readonly string[] = Object.freeze([
  'tokens',
  'cost',
  'attempts',
  'reviewLoops',
  'plannerCalls',
  'steps',
])

/** Closed shape of a known `BudgetAmount`. */
const KNOWN_AMOUNT_FIELDS: readonly string[] = Object.freeze(['kind', 'value'])

/** Closed shape of an unknown `BudgetAmount`. */
const UNKNOWN_AMOUNT_FIELDS: readonly string[] = Object.freeze(['kind', 'reason'])

/** Every scope a §30 ledger may belong to, derived from the limit dictionary. */
const BUDGET_SCOPES: readonly BudgetScope[] = Object.freeze([...new Set(Object.values(BUDGET_LIMIT_SCOPES))])

/** One declared workspace, read whole. */
export function workspaceFromRow(row: SqlRow): SchedulerWorkspaceState {
  const at = rowRef('workspaces', row.workspace_id)
  const workspaceId = requireText(row.workspace_id, at, 'workspace_id')
  const agentIds = optionalDocument(row.agent_ids, at, 'agent_ids', requireTextList)
  const limits = optionalDocument(row.limits, at, 'limits', workspaceLimits)
  const scheduling = optionalDocument(row.scheduling, at, 'scheduling', schedulingLimits)

  return Object.freeze({
    workspaceId,
    enabled: requireStoredFlag(row.enabled, at, 'enabled'),
    ...(agentIds === undefined ? {} : { agentIds }),
    root: requireText(row.root, at, 'root'),
    harnessPolicy: requireOneOf(row.harness_policy, HARNESS_POLICIES, at, 'harness_policy'),
    pools: requireMap(
      requireDocument(row.pools, at, 'pools'),
      at,
      'pools',
      'pool limits',
      (entry, ref, path) => poolLimits(entry, ref, path),
    ),
    roles: requireMap(
      requireDocument(row.roles, at, 'roles'),
      at,
      'roles',
      'role limits',
      (entry, ref, path) => roleLimits(entry, ref, path),
    ),
    ...(limits === undefined ? {} : { limits }),
    ...(scheduling === undefined ? {} : { scheduling }),
    budget: budgetLimits(requireDocument(row.budget, at, 'budget'), at, 'budget'),
    ledgers: budgetLedgers(requireDocument(row.ledgers, at, 'ledgers'), at, 'ledgers'),
  })
}

/** §14 pool limits of one pool. */
function poolLimits(value: unknown, at: RowRef, path: string): PoolLimits {
  const record = requireObject(value, at, path, 'pool limits')
  requireClosed(record, POOL_LIMITS_FIELDS, at, path, 'pool limits')
  return Object.freeze({
    minActive: requireCount(record.minActive, at, `${path}.minActive`),
    maxActive: requireCount(record.maxActive, at, `${path}.maxActive`),
  })
}

/** §14 concurrency limit of one role. */
function roleLimits(value: unknown, at: RowRef, path: string): RoleLimits {
  const record = requireObject(value, at, path, 'role limits')
  requireClosed(record, ROLE_LIMITS_FIELDS, at, path, 'role limits')
  return Object.freeze({ maxActive: requireCount(record.maxActive, at, `${path}.maxActive`) })
}

/**
 * §14 workspace limits.
 *
 * Both fields are optional in the contract, so a document that states one of
 * them is a declaration of that one limit — not of a `maxReviewers` of zero,
 * which would be a hard stop nobody asked for.
 */
function workspaceLimits(value: unknown, at: RowRef, path: string): Partial<WorkspaceLimits> {
  const record = requireObject(value, at, path, 'workspace limits')
  requireClosed(record, WORKSPACE_LIMITS_FIELDS, at, path, 'workspace limits')
  const limits: { maxWorkers?: number; maxReviewers?: number } = {}
  if (record.maxWorkers !== undefined) limits.maxWorkers = requireCount(record.maxWorkers, at, `${path}.maxWorkers`)
  if (record.maxReviewers !== undefined) limits.maxReviewers = requireCount(record.maxReviewers, at, `${path}.maxReviewers`)
  return Object.freeze(limits)
}

/** §16.4 weighted-fair share of one workspace. */
function schedulingLimits(value: unknown, at: RowRef, path: string): WorkspaceSchedulingLimits {
  const record = requireObject(value, at, path, 'scheduling limits')
  requireClosed(record, SCHEDULING_LIMITS_FIELDS, at, path, 'scheduling limits')
  return Object.freeze({
    weight: requireAmount(record.weight, at, `${path}.weight`),
    maxWorkers: requireCount(record.maxWorkers, at, `${path}.maxWorkers`),
  })
}

/** §30 limits one workspace declares; an absent limit is not declared. */
function budgetLimits(value: unknown, at: RowRef, path: string): BudgetLimits {
  const record = requireObject(value, at, path, 'budget limits')
  requireClosed(record, BUDGET_LIMIT_NAMES, at, path, 'budget limits (§30)')
  const limits: Partial<Record<BudgetLimitName, number>> = {}
  for (const name of BUDGET_LIMIT_NAMES) {
    const declared = record[name]
    if (declared === undefined) continue
    limits[name] = requireAmount(declared, at, `${path}.${name}`)
  }
  return Object.freeze(limits)
}

/** §30 measured consumption, one ledger per scope. */
function budgetLedgers(value: unknown, at: RowRef, path: string): readonly BudgetLedger[] {
  const ledgers = requireList(value, at, path, (entry, ref, itemPath) => budgetLedger(entry, ref, itemPath))
  const seen = new Set<BudgetScope>()
  for (const ledger of ledgers) {
    if (seen.has(ledger.scope)) {
      refuse(at, path, `records more than one ledger for the scope "${ledger.scope}"; a scope has one consumption`)
    }
    seen.add(ledger.scope)
  }
  return ledgers
}

/** One §30 ledger: a scope and what it consumed. */
function budgetLedger(value: unknown, at: RowRef, path: string): BudgetLedger {
  const record = requireObject(value, at, path, 'a budget ledger')
  requireClosed(record, BUDGET_LEDGER_FIELDS, at, path, 'a budget ledger')
  return Object.freeze({
    scope: requireOneOf(record.scope, BUDGET_SCOPES, at, `${path}.scope`),
    consumption: budgetConsumption(record.consumption, at, `${path}.consumption`),
  })
}

/** §30/§53 counters of one scope. */
function budgetConsumption(value: unknown, at: RowRef, path: string): BudgetConsumption {
  const record = requireObject(value, at, path, 'a budget consumption')
  requireClosed(record, BUDGET_CONSUMPTION_FIELDS, at, path, 'a budget consumption')
  return Object.freeze({
    tokens: budgetAmount(record.tokens, at, `${path}.tokens`),
    cost: budgetAmount(record.cost, at, `${path}.cost`),
    attempts: requireCount(record.attempts, at, `${path}.attempts`),
    reviewLoops: requireCount(record.reviewLoops, at, `${path}.reviewLoops`),
    plannerCalls: requireCount(record.plannerCalls, at, `${path}.plannerCalls`),
    steps: requireCount(record.steps, at, `${path}.steps`),
  })
}

/**
 * One budget amount, which is a tagged union and not a number.
 *
 * The variant decides the shape: a `known` amount carries its value and an
 * `unknown` one carries why it is unknown. A document holding the other
 * variant's field is refused, so "unknown" can never be read as a number.
 */
function budgetAmount(value: unknown, at: RowRef, path: string): BudgetAmount {
  const record = requireObject(value, at, path, 'a budget amount')
  const kind = requireOneOf(record.kind, ['known', 'unknown'] as const, at, `${path}.kind`)
  if (kind === 'known') {
    requireClosed(record, KNOWN_AMOUNT_FIELDS, at, path, 'a known budget amount')
    return Object.freeze({ kind, value: requireAmount(record.value, at, `${path}.value`) })
  }
  requireClosed(record, UNKNOWN_AMOUNT_FIELDS, at, path, 'an unknown budget amount')
  return Object.freeze({ kind, reason: requireText(record.reason, at, `${path}.reason`) })
}

/**
 * One declared durable identity, read whole.
 *
 * The ADR-004 runtime handles are checked **before** the closed shape, which is
 * what makes the check reachable: an identity carrying a live session handle
 * (`sessionId`, `instanceId`, …) is refused by name — "is a runtime handle" —
 * instead of as one anonymous unknown field. Both refusals would be correct;
 * only this one says why the field can never be there.
 */
function agentIdentity(value: unknown, at: RowRef, agentId: string): AgentIdentity {
  const record = requireObject(
    requireDocument(value, at, 'identity'),
    at,
    'identity',
    'a durable agent identity (§13.4)',
  )
  for (const name of IDENTITY_RUNTIME_FIELDS) {
    if (Object.hasOwn(record, name)) {
      refuse(at, `identity.${name}`, 'is a runtime handle, and a durable identity never carries one (ADR-004, §13.4)')
    }
  }
  requireClosed(record, IDENTITY_FIELDS, at, 'identity', 'a durable agent identity (§13.4)')
  const id = requireText(record.id, at, 'identity.id')
  if (id !== agentId) {
    refuse(at, 'identity.id', `says "${id}" while the row is keyed by "${agentId}"; one identity cannot be two`)
  }
  return Object.freeze({
    id,
    name: requireText(record.name, at, 'identity.name'),
    roleId: requireText(record.roleId, at, 'identity.roleId'),
    blueprintId: requireText(record.blueprintId, at, 'identity.blueprintId'),
    blueprintRevision: requireCount(record.blueprintRevision, at, 'identity.blueprintRevision'),
    status: requireOneOf(record.status, AGENT_INSTANCE_STATES, at, 'identity.status'),
    workspaceOverlays: requireTextList(record.workspaceOverlays, at, 'identity.workspaceOverlays'),
    sessionRefs: requireTextList(record.sessionRefs, at, 'identity.sessionRefs'),
    performanceRefs: requireTextList(record.performanceRefs, at, 'identity.performanceRefs'),
    experienceRefs: requireTextList(record.experienceRefs, at, 'identity.experienceRefs'),
    learningProvenance: requireTextList(record.learningProvenance, at, 'identity.learningProvenance'),
    revision: requireCount(record.revision, at, 'identity.revision'),
  })
}

/** One role: its immutable contract and its evolvable strategy. */
function agentRole(value: unknown, at: RowRef): Role {
  const record = requireDocumentShape(value, ROLE_FIELDS, at, 'role', 'a role (§35)')
  return Object.freeze({
    id: requireText(record.id, at, 'role.id'),
    contract: roleContract(record.contract, at, 'role.contract'),
    contractRevision: requireCount(record.contractRevision, at, 'role.contractRevision'),
    strategy: roleStrategy(record.strategy, at, 'role.strategy'),
    strategyRevision: requireCount(record.strategyRevision, at, 'role.strategyRevision'),
  })
}

/** The immutable part of a role. */
function roleContract(value: unknown, at: RowRef, path: string): RoleContract {
  const record = requireObject(value, at, path, 'a role contract')
  requireClosed(record, ROLE_CONTRACT_FIELDS, at, path, 'a role contract')
  return Object.freeze({
    purpose: requireText(record.purpose, at, `${path}.purpose`),
    requiredCapabilities: requireTextList(record.requiredCapabilities, at, `${path}.requiredCapabilities`),
    workflowPermissions: requireEnumList(record.workflowPermissions, PERMISSIONS, at, `${path}.workflowPermissions`),
    prohibitedActions: requireTextList(record.prohibitedActions, at, `${path}.prohibitedActions`),
    outputContract: requireText(record.outputContract, at, `${path}.outputContract`),
    reviewContract: requireText(record.reviewContract, at, `${path}.reviewContract`),
  })
}

/** The evolvable part of a role. */
function roleStrategy(value: unknown, at: RowRef, path: string): RoleStrategy {
  const record = requireObject(value, at, path, 'a role strategy')
  requireClosed(record, ROLE_STRATEGY_FIELDS, at, path, 'a role strategy')
  return Object.freeze({
    researchApproach: requireTextList(record.researchApproach, at, `${path}.researchApproach`),
    strategyModules: requireTextList(record.strategyModules, at, `${path}.strategyModules`),
    modelPolicy: modelPolicy(record.modelPolicy, at, `${path}.modelPolicy`),
    skillPolicy: skillPolicy(record.skillPolicy, at, `${path}.skillPolicy`),
    learningPolicy: learningPolicy(record.learningPolicy, at, `${path}.learningPolicy`),
  })
}

/** §13.1/§13.3 model routing policy. */
function modelPolicy(value: unknown, at: RowRef, path: string): ModelPolicy {
  const record = requireObject(value, at, path, 'a model policy')
  requireClosed(record, MODEL_POLICY_FIELDS, at, path, 'a model policy')
  return Object.freeze({
    preferred: requireText(record.preferred, at, `${path}.preferred`),
    fallback: requireTextList(record.fallback, at, `${path}.fallback`),
    escalation: requireTextList(record.escalation, at, `${path}.escalation`),
  })
}

/** §13.1 skill policy of a role. */
function skillPolicy(value: unknown, at: RowRef, path: string): SkillPolicy {
  const record = requireObject(value, at, path, 'a skill policy')
  requireClosed(record, SKILL_POLICY_FIELDS, at, path, 'a skill policy')
  return Object.freeze({
    allowed: requireTextList(record.allowed, at, `${path}.allowed`),
    denied: requireTextList(record.denied, at, `${path}.denied`),
  })
}

/** §13.1/§32 what a role may learn. */
function learningPolicy(value: unknown, at: RowRef, path: string): LearningPolicy {
  const record = requireObject(value, at, path, 'a learning policy')
  requireClosed(record, LEARNING_POLICY_FIELDS, at, path, 'a learning policy')
  return Object.freeze({
    strategyEvolution: requireStoredBoolean(record.strategyEvolution, at, `${path}.strategyEvolution`),
    memoryPromotion: requireStoredBoolean(record.memoryPromotion, at, `${path}.memoryPromotion`),
  })
}

/** A boolean inside a JSON document, where it is a real boolean and not `0`/`1`. */
function requireStoredBoolean(value: unknown, at: RowRef, path: string): boolean {
  if (typeof value === 'boolean') return value
  refuse(at, path, `must be a boolean, received ${describe(value)}`)
}

/** §13.3 concrete configuration of a role. */
function agentBlueprint(value: unknown, at: RowRef): AgentBlueprint {
  const record = requireDocumentShape(value, AGENT_BLUEPRINT_FIELDS, at, 'blueprint', 'an agent blueprint (§13.3)')
  return Object.freeze({
    id: requireText(record.id, at, 'blueprint.id'),
    revision: requireCount(record.revision, at, 'blueprint.revision'),
    roleId: requireText(record.roleId, at, 'blueprint.roleId'),
    modelPolicy: modelPolicy(record.modelPolicy, at, 'blueprint.modelPolicy'),
    reasoning: requireOneOf(record.reasoning, REASONING_EFFORTS, at, 'blueprint.reasoning'),
    preset: requireText(record.preset, at, 'blueprint.preset'),
    permissions: requireEnumList(record.permissions, PERMISSIONS, at, 'blueprint.permissions'),
    skills: requireTextList(record.skills, at, 'blueprint.skills'),
    pool: requireText(record.pool, at, 'blueprint.pool'),
  })
}

/**
 * One declared identity with the role and blueprint it resolved.
 *
 * The three documents are cross-checked against each other because they are one
 * row of one fact: an identity that names a blueprint revision other than the
 * one stored beside it would let a tick decide with a configuration the identity
 * never resolved (§13.4), and the row is refused instead of being read with
 * either half.
 */
export function agentFromRow(row: SqlRow): SchedulerAgent {
  const at = rowRef('agents', row.agent_id)
  const agentId = requireText(row.agent_id, at, 'agent_id')
  const identity = agentIdentity(row.identity, at, agentId)
  const role = agentRole(row.role, at)
  const blueprint = agentBlueprint(row.blueprint, at)

  if (blueprint.roleId !== role.id) {
    refuse(at, 'blueprint.roleId', `says "${blueprint.roleId}" while the stored role is "${role.id}"`)
  }
  if (blueprint.roleId !== identity.roleId) {
    refuse(at, 'identity.roleId', `says "${identity.roleId}" while the stored blueprint configures the role "${blueprint.roleId}"`)
  }
  if (blueprint.id !== identity.blueprintId) {
    refuse(at, 'identity.blueprintId', `says "${identity.blueprintId}" while the stored blueprint is "${blueprint.id}"`)
  }
  if (blueprint.revision !== identity.blueprintRevision) {
    refuse(at, 'identity.blueprintRevision', `says ${identity.blueprintRevision} while the stored blueprint revision is ${blueprint.revision}`)
  }

  return Object.freeze({ identity, role, blueprint })
}
