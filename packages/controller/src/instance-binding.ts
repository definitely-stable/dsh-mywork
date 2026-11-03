/**
 * The durable instance bindings: which session runs as which agent instance,
 * what it was admitted for, and the resource state it holds right now (§15,
 * §13.5, §16.2).
 *
 * This module owns two things and nothing else: the read of the
 * `runtime_binding` rows created by `./instance-binding-schema.ts`, and the
 * writes that open, move, and close them. It measures nothing and derives no
 * state: every resource state it stores is one a caller observed — a model call
 * in flight, a tool running, a wait — and every timestamp comes from the injected
 * clock, so a number in this table is a number MyWork was told rather than one it
 * invented (§53).
 *
 * ## Why the binding is durable
 *
 * A binding outlives the process that opened it. A session that was running when
 * the controller died is still a session the platform lists, and the instance it
 * was running as still charges capacity (§15); a binding kept only in memory
 * would come back as "this deployment never started anything", which is the
 * false-empty state this slice exists to prevent. `session_id` being the primary
 * key is what makes the row a single answer: one live session, one instance,
 * reopened or reconciled — never a second competing row.
 *
 * ## A row is returned whole or the read refuses
 *
 * A stored row this build cannot read faithfully — a `resource_state` or a
 * `resource_producer` outside the dictionaries, an empty required column, a
 * column the row does not carry, a close that precedes its open — raises
 * `ControllerRuntimeError('instance-unbound')` naming the table, the session, the
 * field, and the reason. The row is deliberately **not** skipped, and it is never
 * read as `idle`: skipping would report a corrupted binding as "nobody is bound",
 * and substituting `idle` would let a tick admit work against a state nobody
 * observed. `state-unavailable` cannot carry either refusal: there the source is
 * missing, here the source answered and the answer cannot be resolved.
 *
 * ## Every write is authorized (§8)
 *
 * `agent.session-ids` is owned by the MyWork database, so every mutation — `bind`,
 * `transition`, `close`, and the closing half of `reconcile` — begins with
 * `assertWriteAuthority('agent.session-ids', owner, meta)` and returns that refusal
 * unchanged when it fails, having written nothing. The owner is `'mywork-db'`
 * unless a caller passes another one; the option exists so the refusal is
 * reachable in a test, not so a deployment can hand the domain to a different
 * writer.
 *
 * A malformed input is raised as `ControllerRuntimeError('invalid-input')` before
 * the authority check and before any statement runs: a blank id, a state outside
 * `RESOURCE_STATES`, a producer that is not the one that state comes from, or an
 * operation identity without an id or a correlation id are program errors, and a
 * program error is never answered with a domain outcome — least of all one that
 * would say a write was refused when nothing was ever asked of the store.
 *
 * ## The read path and its price
 *
 * Reads go through `MyWorkStore.read` (R-56), the store's lock-free statement
 * surface: the statements run on the store's own connection **outside** any
 * transaction, so a read issues no `BEGIN`, takes no write lock, and on WAL
 * neither blocks a writer nor waits for one. The surface carries `get` and `all`
 * only, so this module cannot write through it even by mistake. Writes go through
 * `MyWorkStore.transaction`, where the existence check and the statement it
 * decides are one unit: a concurrent writer cannot slip a row in between them.
 *
 * Columns come from {@link INSTANCE_BINDING_FIELDS} and every row is assembled by
 * name rather than by position, so reordering the DDL cannot silently swap a
 * session for an instance. Snapshots are frozen and never hand out a reference
 * into the store's own state.
 *
 * @module
 */

import {
  RESOURCE_STATES,
  type AgentId,
  type AgentInstanceId,
  type AttemptId,
  type AuthorityOwner,
  type ClockPort,
  type EpochMs,
  type OperationMeta,
  type ResourceState,
  type Result,
  type SessionId,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import { MyWorkError, assertWriteAuthority, fail, ok, systemClock } from '@dsh-mywork/core'
import type { MyWorkStore, SqlReader, SqlRow } from '@dsh-mywork/storage'

import { ControllerRuntimeError } from './errors.ts'
import { INSTANCE_BINDING_FIELDS, INSTANCE_BINDING_TABLE } from './instance-binding-schema.ts'

/** Prefix of every instance identifier MyWork derives from a session. */
export const INSTANCE_ID_PREFIX = 'mywork-instance-'

/**
 * The instance identifier of one session.
 *
 * Derived, not minted: the same session always names the same instance, in this
 * process and in the one that resumes after a restart, so a binding written
 * before a crash still names the instance the deployment is running. Every writer
 * refuses a blank session id before it reaches this derivation; the function
 * itself is total, like the attempt-run id it mirrors.
 * @param sessionId - the session the instance runs.
 * @returns the instance identifier.
 */
export function instanceIdOf(sessionId: SessionId): AgentInstanceId {
  return `${INSTANCE_ID_PREFIX}${sessionId}`
}

/**
 * The boundary that creates one resource state (§15).
 *
 * The vocabulary is closed: a state is produced by the component that knows it is
 * true, and a caller that cannot name that component has no state to declare.
 */
export type ResourceStateProducer =
  /** A call the runtime started: `model-active`, `tool-active` (§18.2). */
  | 'attempt-run'
  /** The durable review queue: `review-waiting`. */
  | 'review-queue'
  /** The task graph: `waiting-dependency`. */
  | 'task-graph'
  /** The admission-hold path: `waiting-external`. */
  | 'hold-path'
  /** The human-decision record: `waiting-human` (ADR-034). */
  | 'human-decision'
  /** The instance lifecycle itself: `idle`, `sleeping`. */
  | 'instance-lifecycle'

/**
 * Which boundary produces each state.
 *
 * The record is total over `ResourceState`, so a state added to §15 without a
 * producer fails the build instead of reaching a row with a producer nobody
 * declared.
 */
export const RESOURCE_STATE_PRODUCERS: Readonly<Record<ResourceState, ResourceStateProducer>> = Object.freeze({
  'model-active': 'attempt-run',
  'tool-active': 'attempt-run',
  'review-waiting': 'review-queue',
  'waiting-dependency': 'task-graph',
  'waiting-external': 'hold-path',
  'waiting-human': 'human-decision',
  idle: 'instance-lifecycle',
  sleeping: 'instance-lifecycle',
})

/**
 * Every producer, derived from the map above.
 *
 * A reader checks a stored value against this list rather than against a second
 * literal, so the producers the build knows are exactly the ones a writer can
 * write.
 */
const RESOURCE_STATE_PRODUCER_NAMES: readonly ResourceStateProducer[] = Object.freeze([
  ...new Set(Object.values(RESOURCE_STATE_PRODUCERS)),
])

/** One durable binding, read whole. */
export interface InstanceBindingRecord {
  /** The session the instance runs. */
  readonly sessionId: SessionId
  /** The instance the session runs as; derived from the session id. */
  readonly instanceId: AgentInstanceId
  /** The durable identity the session was admitted for. */
  readonly agentId: AgentId
  /** The workspace the session was admitted in. */
  readonly workspaceId: WorkspaceId
  /** The attempt the session runs, when one was declared. */
  readonly attemptId?: AttemptId
  /** The resource state the instance holds right now (§15). */
  readonly resource: ResourceState
  /** The boundary that produced that state. */
  readonly producer: ResourceStateProducer
  /** Clock reading the binding was opened at. */
  readonly openedAt: EpochMs
  /** Clock reading the binding was closed at; absent while it is open. */
  readonly closedAt?: EpochMs
}

/** Fields of {@link InstanceBindingRecord}, in the order the type declares them. */
export const INSTANCE_BINDING_RECORD_FIELDS: readonly string[] = Object.freeze([
  'sessionId',
  'instanceId',
  'agentId',
  'workspaceId',
  'attemptId',
  'resource',
  'producer',
  'openedAt',
  'closedAt',
])

/** Input of {@link InstanceBindingStore.bind}: a session that starts running. */
export interface OpenInstanceBinding {
  /** The session to bind; it must not hold a binding yet. */
  readonly sessionId: SessionId
  /** The durable identity the session runs as. */
  readonly agentId: AgentId
  /** The workspace the session runs in. */
  readonly workspaceId: WorkspaceId
  /** The attempt the session runs, when there is one. */
  readonly attemptId?: AttemptId
  /**
   * The state the instance starts in.
   *
   * Required: there is no default state, because a binding that holds nothing
   * would charge nothing (§15) and would report an instance nobody observed.
   */
  readonly resource: ResourceState
  /** The boundary that produced `resource`. */
  readonly producer: ResourceStateProducer
  /** Identity of this mutation. */
  readonly meta: OperationMeta
}

/** Input of {@link InstanceBindingStore.transition}: a state the caller observed. */
export interface TransitionInstanceBinding {
  /** The session whose instance moved. */
  readonly sessionId: SessionId
  /** The state it holds now. */
  readonly resource: ResourceState
  /** The boundary that produced `resource`. */
  readonly producer: ResourceStateProducer
  /** Identity of this mutation. */
  readonly meta: OperationMeta
}

/** Input of {@link InstanceBindingStore.close}: a session that stopped running. */
export interface CloseInstanceBinding {
  /** The session whose binding is closed. */
  readonly sessionId: SessionId
  /** Identity of this mutation. */
  readonly meta: OperationMeta
}

/** Input of {@link InstanceBindingStore.reconcile}: the platform's live sessions. */
export interface ReconcileInstanceBindings {
  /** Sessions the platform lists right now. */
  readonly liveSessions: readonly SessionId[]
  /** Identity of this mutation. */
  readonly meta: OperationMeta
}

/** Inputs of `createInstanceBindingStore` beyond the open store. */
export interface InstanceBindingStoreOptions {
  /** Time source for `opened_at`/`closed_at`; defaults to the system clock. */
  readonly clock?: ClockPort
  /**
   * Owner the writes are performed as.
   *
   * It exists so the `SECURITY_DENIED` refusal is reachable in a test; a
   * production composition passes nothing and writes as the MyWork database,
   * which is the domain's only owner (§8).
   */
  readonly authority?: AuthorityOwner
}

/** The durable bindings of one deployment. */
export interface InstanceBindingStore {
  /**
   * Open a binding for a session that starts running.
   * @param input - the session, its identity and workspace, and its first state.
   * @returns the stored binding, or `TASK_CONFLICT` when the session already
   *   holds one — a closed binding included, because an instance is not reused.
   */
  bind(input: OpenInstanceBinding): Result<InstanceBindingRecord>
  /**
   * Move an open binding to the state the caller observed.
   * @param input - the session and its new state.
   * @returns the stored binding, or `TASK_CONFLICT` when no open binding exists.
   */
  transition(input: TransitionInstanceBinding): Result<InstanceBindingRecord>
  /**
   * Close an open binding: the session stopped running.
   * @param input - the session to close.
   * @returns `true` when a row was open and was closed, `false` when there was
   *   nothing to close — which changes nothing.
   */
  close(input: CloseInstanceBinding): Result<boolean>
  /**
   * Close every open binding whose session the platform no longer lists.
   * @param input - the live sessions, and operation identity.
   * @returns the session ids that were closed, in the store's order.
   */
  reconcile(input: ReconcileInstanceBindings): Result<readonly SessionId[]>
  /** Open bindings, ordered by `session_id`. */
  openBindings(): readonly InstanceBindingRecord[]
  /** One binding, open or closed. */
  bindingOf(sessionId: SessionId): InstanceBindingRecord | undefined
  /** Every row including closed ones, ordered by `session_id`. */
  allBindings(): readonly InstanceBindingRecord[]
}

/** The projection source these rows belong to, as a refusal names it. */
const SOURCE = 'instances'

/** The domain this store writes (§8): the MyWork database is its only owner. */
const AUTHORITY_DOMAIN = 'agent.session-ids'

/** The owner a production composition writes as. */
const DEFAULT_AUTHORITY: AuthorityOwner = 'mywork-db'

/** Every column, in stored order, so a row is read by name. */
const COLUMNS = INSTANCE_BINDING_FIELDS.join(', ')

const SELECT_OPEN_BINDINGS = `SELECT ${COLUMNS} FROM ${INSTANCE_BINDING_TABLE} WHERE closed_at IS NULL ORDER BY session_id ASC`
const SELECT_ALL_BINDINGS = `SELECT ${COLUMNS} FROM ${INSTANCE_BINDING_TABLE} ORDER BY session_id ASC`
const SELECT_ONE_BINDING = `SELECT ${COLUMNS} FROM ${INSTANCE_BINDING_TABLE} WHERE session_id = ?`
const SELECT_ONE_OPEN_BINDING = `${SELECT_ONE_BINDING} AND closed_at IS NULL`

const INSERT_BINDING = `
INSERT INTO ${INSTANCE_BINDING_TABLE}
  (session_id, instance_id, agent_id, workspace_id, attempt_id, resource_state, resource_producer, opened_at, closed_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
`

const MOVE_BINDING = `
UPDATE ${INSTANCE_BINDING_TABLE}
   SET resource_state = ?, resource_producer = ?
 WHERE session_id = ? AND closed_at IS NULL
`

const CLOSE_BINDING = `
UPDATE ${INSTANCE_BINDING_TABLE}
   SET closed_at = ?
 WHERE session_id = ? AND closed_at IS NULL
`

/**
 * Build the durable binding store over an open state store.
 * @param db - the open store whose `runtime_binding` table holds the bindings.
 * @param options - optional clock and write owner; see
 *   {@link InstanceBindingStoreOptions}.
 * @returns the store; reads take no transaction and every write is authorized.
 * @throws {TypeError} when `db` is not an open store or `clock` cannot read time
 *   — both are composition mistakes, and neither has a domain outcome.
 */
export function createInstanceBindingStore(
  db: MyWorkStore,
  options: InstanceBindingStoreOptions = {},
): InstanceBindingStore {
  if (db === null || typeof db !== 'object' || typeof db.read !== 'function' || typeof db.transaction !== 'function') {
    throw new TypeError('dsh-mywork: the instance-binding store needs an open MyWork store')
  }
  const clock = options.clock ?? systemClock
  if (clock === null || typeof clock !== 'object' || typeof clock.now !== 'function') {
    throw new TypeError('dsh-mywork: the instance-binding store needs a clock exposing now()')
  }
  const owner: AuthorityOwner = options.authority ?? DEFAULT_AUTHORITY

  // Bound through an arrow, never extracted: `read` is a method of the store's
  // implementation, and handing it out unbound would detach it from the
  // connection it reads on.
  const read = <T>(body: (reader: SqlReader) => T): T => db.read(body)

  /** Every row one statement matches, assembled by name and frozen. */
  function readBindings(sql: string): readonly InstanceBindingRecord[] {
    return deepFreeze(read(reader => reader.all(sql).map(row => bindingFromRow(row))))
  }

  return Object.freeze({
    bind(input: OpenInstanceBinding): Result<InstanceBindingRecord> {
      const sessionId = requireId(input?.sessionId, 'sessionId')
      const agentId = requireId(input?.agentId, 'agentId')
      const workspaceId = requireId(input?.workspaceId, 'workspaceId')
      const attemptId = optionalId(input?.attemptId, 'attemptId')
      const resource = requireResourceState(input?.resource)
      const producer = requireProducer(input?.producer, resource)
      const meta = requireMeta(input?.meta)
      const authority = assertWriteAuthority(AUTHORITY_DOMAIN, owner, meta)
      if (!authority.ok) return authority

      const instanceId = instanceIdOf(sessionId)
      const openedAt = clock.now()
      return db.transaction(tx => {
        // The check and the insert are one unit: two writers racing for the same
        // session cannot both find it unbound, so the second one is told the
        // domain outcome instead of hitting the primary key.
        if (tx.get(SELECT_ONE_BINDING, sessionId) !== undefined) {
          return fail(
            new MyWorkError(
              'TASK_CONFLICT',
              `dsh-mywork: session "${sessionId}" already holds the instance binding "${instanceId}"; a binding is opened once and closed, never reused`,
              { details: { sessionId, instanceId } },
            ),
            meta,
          )
        }
        tx.run(
          INSERT_BINDING,
          sessionId,
          instanceId,
          agentId,
          workspaceId,
          attemptId ?? null,
          resource,
          producer,
          openedAt,
        )
        return ok(
          Object.freeze({
            sessionId,
            instanceId,
            agentId,
            workspaceId,
            ...(attemptId === undefined ? {} : { attemptId }),
            resource,
            producer,
            openedAt,
          }),
          meta,
        )
      })
    },

    transition(input: TransitionInstanceBinding): Result<InstanceBindingRecord> {
      const sessionId = requireId(input?.sessionId, 'sessionId')
      const resource = requireResourceState(input?.resource)
      const producer = requireProducer(input?.producer, resource)
      const meta = requireMeta(input?.meta)
      const authority = assertWriteAuthority(AUTHORITY_DOMAIN, owner, meta)
      if (!authority.ok) return authority

      return db.transaction(tx => {
        const open = openBindingRow(tx, sessionId)
        if (open === undefined) {
          return fail(
            new MyWorkError(
              'TASK_CONFLICT',
              `dsh-mywork: session "${sessionId}" holds no open instance binding to move to "${resource}"`,
              { details: { sessionId, resource } },
            ),
            meta,
          )
        }
        // The `closed_at IS NULL` guard is the same condition the read applied;
        // inside one transaction no writer can slip between the two, so the row
        // this statement matches is the row that was read.
        tx.run(MOVE_BINDING, resource, producer, sessionId)
        return ok(Object.freeze({ ...open, resource, producer }), meta)
      })
    },

    close(input: CloseInstanceBinding): Result<boolean> {
      const sessionId = requireId(input?.sessionId, 'sessionId')
      const meta = requireMeta(input?.meta)
      const authority = assertWriteAuthority(AUTHORITY_DOMAIN, owner, meta)
      if (!authority.ok) return authority

      return db.transaction(tx => {
        const open = openBindingRow(tx, sessionId)
        if (open === undefined) {
          // Nothing to close is not a failure: the caller asked the session to
          // stop, and a session that already stopped is in the state it asked
          // for. No row is touched, so a closed binding keeps its own closed_at.
          return ok(false, meta)
        }
        tx.run(CLOSE_BINDING, clock.now(), sessionId)
        return ok(true, meta)
      })
    },

    reconcile(input: ReconcileInstanceBindings): Result<readonly SessionId[]> {
      const liveSessions = requireLiveSessions(input?.liveSessions)
      const meta = requireMeta(input?.meta)
      const authority = assertWriteAuthority(AUTHORITY_DOMAIN, owner, meta)
      if (!authority.ok) return authority

      const closedAt = clock.now()
      return db.transaction(tx => {
        const live = new Set(liveSessions)
        const closed: SessionId[] = []
        for (const row of tx.all(SELECT_OPEN_BINDINGS).map(entry => bindingFromRow(entry))) {
          // A live session keeps its binding: the platform listing it is what
          // makes the row's instance observable, whatever the row says the
          // instance is doing.
          if (live.has(row.sessionId)) continue
          tx.run(CLOSE_BINDING, closedAt, row.sessionId)
          closed.push(row.sessionId)
        }
        // The statement ordered the rows by session id, so the answer is sorted
        // in the store's own order rather than in the caller's list order.
        return ok(Object.freeze(closed), meta)
      })
    },

    openBindings(): readonly InstanceBindingRecord[] {
      return readBindings(SELECT_OPEN_BINDINGS)
    },

    bindingOf(sessionId: SessionId): InstanceBindingRecord | undefined {
      if (typeof sessionId !== 'string') {
        invalid('sessionId', `must be an id, received ${describe(sessionId)}`)
      }
      const row = read(reader => reader.get(SELECT_ONE_BINDING, sessionId))
      return row === undefined ? undefined : bindingFromRow(row)
    },

    allBindings(): readonly InstanceBindingRecord[] {
      return readBindings(SELECT_ALL_BINDINGS)
    },
  })
}

/**
 * Read one open binding, or `undefined` when the session has none.
 *
 * A row that exists but cannot be read faithfully refuses the whole call: the
 * answer to "is this session bound" must never be a silent `undefined`.
 */
function openBindingRow(reader: SqlReader, sessionId: SessionId): InstanceBindingRecord | undefined {
  const row = reader.get(SELECT_ONE_OPEN_BINDING, sessionId)
  return row === undefined ? undefined : bindingFromRow(row)
}

/** Why one stored row cannot be read faithfully. */
type UnreadableReason =
  /** A required column is empty. */
  | 'empty-required-column'
  /** The statement did not return a column this build reads. */
  | 'missing-column'
  /** `resource_state` is not one of `RESOURCE_STATES`. */
  | 'unknown-resource-state'
  /** `resource_producer` is not one of the producers this build knows. */
  | 'unknown-resource-producer'
  /** An `INTEGER` column does not hold epoch milliseconds. */
  | 'invalid-timestamp'
  /** The binding was closed before it was opened. */
  | 'closed-before-opened'

/**
 * Refuse to hand out a row that cannot be read faithfully.
 *
 * The code is `instance-unbound`: one durable row exists and cannot be resolved
 * into an observation, which is exactly the state a tick may not act on. The row
 * is deliberately **not** skipped and never read as `idle`.
 */
function refuse(at: string, field: string, reason: UnreadableReason, detail: string): never {
  throw new ControllerRuntimeError(
    'instance-unbound',
    `dsh-mywork: the durable instance binding "${at}" cannot be read: ${field} ${detail}`,
    {
      details: Object.freeze({
        source: SOURCE,
        table: INSTANCE_BINDING_TABLE,
        sessionId: at,
        field,
        reason,
      }),
    },
  )
}

/**
 * Refuse an input the store cannot accept as a mutation.
 *
 * It is `invalid-input` and not a domain outcome because nothing about the domain
 * is wrong: the caller asked with a value the store can never have written, so
 * there is no state to report on. It is raised before the authority check, so a
 * denied caller is never told "denied" for a mutation that could not have run.
 */
function invalid(field: string, detail: string): never {
  throw new ControllerRuntimeError(
    'invalid-input',
    `dsh-mywork: the instance-binding store cannot accept ${field}: ${detail}`,
    { details: Object.freeze({ source: SOURCE, field }) },
  )
}

/** A short, non-secret description of a value for a refusal message. */
function describe(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'nothing'
  if (typeof value === 'string') {
    return value.length > 60 ? `"${value.slice(0, 57)}…"` : `"${value}"`
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'object') return Array.isArray(value) ? 'an array' : 'an object'
  return typeof value
}

/** One identifier a write names: a non-empty string, or a program error. */
function requireId(value: unknown, field: string): string {
  if (typeof value === 'string' && value.trim() !== '') return value
  invalid(field, `must be a non-empty id, received ${describe(value)}`)
}

/** An identifier a write does not have to name. */
function optionalId(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requireId(value, field)
}

/** A state from the §15 vocabulary. */
function requireResourceState(value: unknown): ResourceState {
  if (typeof value === 'string' && (RESOURCE_STATES as readonly string[]).includes(value)) {
    return value as ResourceState
  }
  invalid('resource', `must be one of ${RESOURCE_STATES.join(', ')}, received ${describe(value)}`)
}

/**
 * The producer of the state being declared.
 *
 * A producer that is not the one §15 reserves for the state is refused rather
 * than stored: the pair is read back as one fact, and a caller that names the
 * wrong boundary would make a live call look like a wait.
 */
function requireProducer(value: unknown, resource: ResourceState): ResourceStateProducer {
  const expected = RESOURCE_STATE_PRODUCERS[resource]
  if (value === expected) return expected
  invalid('producer', `must be "${expected}" for the state "${resource}", received ${describe(value)}`)
}

/** The operation identity of one mutation. */
function requireMeta(value: unknown): OperationMeta {
  if (value === null || typeof value !== 'object') {
    invalid('meta', `must carry the operation identity of this mutation, received ${describe(value)}`)
  }
  const meta = value as OperationMeta
  requireId(meta.operationId, 'meta.operationId')
  requireId(meta.correlationId, 'meta.correlationId')
  return meta
}

/** The sessions the platform lists, each one an id. */
function requireLiveSessions(value: unknown): readonly SessionId[] {
  if (!Array.isArray(value)) {
    invalid('liveSessions', `must be the array of sessions the platform lists, received ${describe(value)}`)
  }
  return Object.freeze(value.map((entry, index) => requireId(entry, `liveSessions[${index}]`)))
}

/**
 * One stored row, read whole or refused.
 *
 * `session_id` doubles as the refusal's label, so it is read first and described
 * rather than quoted when even the key is unusable; every other column is then
 * read by name. The producer is checked against the dictionary and read as it was
 * stored — the row states both halves of the pair, and the store is what wrote
 * them.
 */
function bindingFromRow(row: SqlRow): InstanceBindingRecord {
  requireColumns(row)
  const at = rowLabel(row.session_id)
  const sessionId = requireText(row.session_id, at, 'session_id')
  const instanceId = requireText(row.instance_id, at, 'instance_id')
  const agentId = requireText(row.agent_id, at, 'agent_id')
  const workspaceId = requireText(row.workspace_id, at, 'workspace_id')
  const attemptId = optionalText(row.attempt_id, at, 'attempt_id')
  const resource = requireOneOf(row.resource_state, RESOURCE_STATES, at, 'resource_state', 'unknown-resource-state')
  const producer = requireOneOf(
    row.resource_producer,
    RESOURCE_STATE_PRODUCER_NAMES,
    at,
    'resource_producer',
    'unknown-resource-producer',
  )
  const openedAt = requireTimestamp(row.opened_at, at, 'opened_at')
  const closedAt = optionalTimestamp(row.closed_at, at, 'closed_at')
  if (closedAt !== undefined && closedAt < openedAt) {
    refuse(at, 'closed_at', 'closed-before-opened', `says ${closedAt} while the binding opened at ${openedAt}`)
  }

  return Object.freeze({
    sessionId,
    instanceId,
    agentId,
    workspaceId,
    ...(attemptId === undefined ? {} : { attemptId }),
    resource,
    producer,
    openedAt,
    ...(closedAt === undefined ? {} : { closedAt }),
  })
}

/**
 * Every column the statement was asked for is in the row.
 *
 * A column absent from the row is a schema this build cannot read — and a row
 * read around a missing column would report whatever the remaining ones happen to
 * spell, so it is refused rather than patched.
 */
function requireColumns(row: SqlRow): void {
  const at = rowLabel(row.session_id)
  for (const name of INSTANCE_BINDING_FIELDS) {
    if (!Object.hasOwn(row, name)) {
      refuse(at, name, 'missing-column', 'is missing from the row this build reads')
    }
  }
}

/** The row's own key, for a refusal that has to name a row whose key may be broken. */
function rowLabel(value: unknown): string {
  return typeof value === 'string' && value.trim() !== '' ? value : describe(value)
}

/** A non-empty string a stored row must carry. */
function requireText(value: unknown, at: string, field: string): string {
  if (typeof value === 'string' && value.trim() !== '') return value
  refuse(at, field, 'empty-required-column', `must be a non-empty string, received ${describe(value)}`)
}

/** A non-empty string a stored row may leave unstated. */
function optionalText(value: unknown, at: string, field: string): string | undefined {
  return value === null ? undefined : requireText(value, at, field)
}

/** One member of a closed vocabulary, read from a stored row. */
function requireOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  at: string,
  field: string,
  reason: UnreadableReason,
): T {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T
  refuse(at, field, reason, `must be one of ${allowed.join(', ')}, received ${describe(value)}`)
}

/** Epoch milliseconds a stored row must carry. */
function requireTimestamp(value: unknown, at: string, field: string): EpochMs {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  refuse(at, field, 'invalid-timestamp', `must be epoch milliseconds, received ${describe(value)}`)
}

/** A timestamp a stored row may leave unstated, because the binding is open. */
function optionalTimestamp(value: unknown, at: string, field: string): EpochMs | undefined {
  return value === null ? undefined : requireTimestamp(value, at, field)
}

/**
 * Own every object in one snapshot.
 *
 * The records are built fresh and frozen by their reader, so this restates the
 * guarantee at the boundary: a caller that receives a snapshot cannot write
 * through it, whenever a builder is added or changed.
 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry)
    Object.freeze(value)
  }
  return value
}
