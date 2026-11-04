/**
 * The §30 guard in front of every model request of a MyWork session (T05-C).
 *
 * The admission gate decided once per attempt; a session then made as many
 * model calls as it liked, and the token meter could only say afterwards how
 * many it had made. This module closes the gap at the one place DSH lets a
 * plugin stop a call before the provider sees it — the `agent/pre-step`
 * waterfall — and records what each call actually cost from the
 * `assistant/message` event that carries the provider's usage.
 *
 * Five facts about the shape are deliberate:
 *
 * - **One durable row per request.** The key is `session:turn:step`, the
 *   identity DSH gives a step. A pre-step that runs twice for the same step
 *   finds its row and reserves nothing new; a usage event delivered twice
 *   settles once. Totals are always summed from these rows, never kept as a
 *   counter that a restart could lose or double.
 * - **A reservation is charged until usage replaces it.** Admission reserves
 *   the step's estimate in the same transaction that checks the limits, so two
 *   parallel steps cannot both pass on the same remaining budget. A row whose
 *   usage never arrives stays charged at its estimate; a step whose estimate was
 *   unknown stays unknown, and a declared token limit then refuses the next step
 *   as unverifiable instead of letting it through.
 * - **A retried call is charged at the estimate.** DSH records a provider call
 *   that committed no message (a failed, retried, or cancelled call) as
 *   `assistant/attempt`, which carries no usage. Each one adds the step's
 *   reservation to the step's charge: the provider may have billed it, and an
 *   uncounted call is how a token limit is silently outrun.
 * - **Only MyWork sessions are guarded.** A session is MyWork's when the
 *   attempt-run port registered it before its prompt was admitted
 *   ({@link ModelRequestLedger.register}), or when it is a subagent of such a
 *   session; every other session of the host passes untouched. Inside a MyWork
 *   session every doubt rejects the step.
 * - **The limits are the workspace's declared §30 limits.** The scopes this
 *   module measures are `task` and `workspace-day`; a declared limit of another
 *   scope (`provider-day`, `optimizer-day`) is refused by the admission gate as
 *   unmeasured, and a declared cost limit is refused as unverifiable because no
 *   request is priced here.
 * @module
 */

import {
  EMPTY_BUDGET_CONSUMPTION,
  type AttemptId,
  type BudgetAmount,
  type BudgetDecision,
  type BudgetLedger,
  type BudgetLimits,
  type ClockPort,
  type SessionId,
} from '@dsh-mywork/contracts'
import { addAmounts, decideBudgetAdmission, knownAmount, readCallTokens, systemClock, unknownAmount } from '@dsh-mywork/core'
import type { Migration, MigrationContext, MyWorkStore, MyWorkTransaction, SqlRow } from '@dsh-mywork/storage'

/** Journal name of the migration that creates the request tables. */
export const MODEL_REQUEST_SCHEMA_NAME = 'model-request'

/** Key the composition root requests the version under. */
export const MODEL_REQUEST_ALLOCATION_KEY = 'model-request'

/** Sessions a MyWork attempt runs in, registered before their prompt. */
export const MODEL_SESSION_TABLE = 'model_session'

/** One row per model request of a guarded session. */
export const MODEL_REQUEST_TABLE = 'model_request'

/**
 * The request DDL, frozen as text: a later change arrives by its own migration.
 *
 * `session_id` is the session that made the request, which for a subagent is
 * not the registered session; `owner_session_id` is the registered one.
 * `reserved_tokens` is nullable on purpose: `NULL` is an estimate nobody could
 * take, which is charged as unknown rather than as zero.
 */
const MODEL_REQUEST_DDL = `
CREATE TABLE ${MODEL_SESSION_TABLE} (
  session_id    TEXT    NOT NULL PRIMARY KEY,
  attempt_id    TEXT    NOT NULL,
  task_id       TEXT    NOT NULL,
  workspace_id  TEXT    NOT NULL,
  registered_at INTEGER NOT NULL
) STRICT;
CREATE TABLE ${MODEL_REQUEST_TABLE} (
  request_key        TEXT    NOT NULL PRIMARY KEY,
  session_id         TEXT    NOT NULL,
  owner_session_id   TEXT    NOT NULL REFERENCES ${MODEL_SESSION_TABLE} (session_id),
  attempt_id         TEXT    NOT NULL,
  task_id            TEXT    NOT NULL,
  workspace_id       TEXT    NOT NULL,
  turn               INTEGER NOT NULL CHECK (turn >= 0),
  step               INTEGER NOT NULL CHECK (step >= 0),
  state              TEXT    NOT NULL CHECK (state IN ('reserved', 'settled')),
  reserved_tokens    INTEGER CHECK (reserved_tokens IS NULL OR reserved_tokens >= 0),
  retried_calls      INTEGER NOT NULL DEFAULT 0 CHECK (retried_calls >= 0),
  input_tokens       INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens      INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  cache_read_tokens  INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0),
  cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
  reserved_at        INTEGER NOT NULL,
  settled_at         INTEGER
) STRICT;
CREATE INDEX ${MODEL_REQUEST_TABLE}_task ON ${MODEL_REQUEST_TABLE} (task_id);
CREATE INDEX ${MODEL_REQUEST_TABLE}_workspace ON ${MODEL_REQUEST_TABLE} (workspace_id, reserved_at);
`

/**
 * Build the request migration for the version the allocator handed out.
 * @param version - the allocated version.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createModelRequestMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(`dsh-mywork: the model-request migration needs a positive allocated version, received ${String(version)}`)
  }
  return Object.freeze({
    version,
    name: MODEL_REQUEST_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(MODEL_REQUEST_DDL)
    },
  })
}

/** One step DSH proposes or settles, as its events name it. */
export interface ModelRequestStep {
  /** Session that makes the request. */
  readonly sessionId: SessionId
  readonly turn: number
  readonly step: number
  /**
   * The sessions above it in its subagent lineage, nearest first. A subagent's
   * request is charged to the registered session it descends from.
   */
  readonly lineage?: readonly SessionId[]
}

/** What the guard answers for one proposed step. */
export type ModelRequestVerdict =
  /** Not a MyWork session: the step is none of this module's business. */
  | { readonly kind: 'pass' }
  /** Admitted; the reservation is on record (or was already, for a repeated step). */
  | { readonly kind: 'enter'; readonly repeated: boolean }
  /** Refused; the step must not reach the provider. */
  | { readonly kind: 'reject'; readonly reason: string; readonly decision?: BudgetDecision }

/** What one settlement report did. */
export type ModelUsageSettlement = 'settled' | 'already-settled' | 'retry-counted' | 'not-guarded'

/** Everything the ledger reads. */
export interface ModelRequestLedgerDeps {
  /** The open controller store; absent while this controller does not lead. */
  readonly store: () => MyWorkStore | undefined
  /** The declared §30 limits of one workspace; `undefined` when none can be read. */
  readonly limits: (workspaceId: string) => BudgetLimits | undefined | Promise<BudgetLimits | undefined>
  /** Time source of the rows and of the day window. */
  readonly clock?: ClockPort
}

/**
 * The token estimate of the step about to run: the request plus its output
 * reserve. It is asked only for a guarded step. An unknown amount is a legal
 * answer and is charged as unknown; a throw is charged as unknown too.
 */
export type ModelRequestEstimate = () => BudgetAmount | Promise<BudgetAmount>

/** The guard and its durable book. */
export interface ModelRequestLedger {
  /**
   * Record that a session runs one MyWork attempt. Called before the session's
   * prompt is admitted, so its first step is already guarded. Idempotent for the
   * same attempt; a session claimed by another attempt is refused.
   * @throws {Error} when the book is closed, the attempt is unknown, or the session is claimed.
   */
  register(sessionId: SessionId, attemptId: AttemptId): void
  /** Decide one proposed step and reserve its estimate when it is admitted. */
  preStep(step: ModelRequestStep, estimate: ModelRequestEstimate): Promise<ModelRequestVerdict>
  /** Replace a step's reservation with the usage its provider reported. */
  settle(step: ModelRequestStep, usage: unknown): ModelUsageSettlement
  /** Count one provider call of a step that committed no message. */
  retried(step: ModelRequestStep): ModelUsageSettlement
}

/** The request key of one step. */
export function modelRequestKey(step: ModelRequestStep): string {
  return `${step.sessionId}:${step.turn}:${step.step}`
}

/** Milliseconds of one day; the `workspace-day` window is the UTC day of the step. */
const DAY_MS = 86_400_000

/** The columns every charge is computed from. */
const CHARGE_COLUMNS = 'request_key, attempt_id, state, reserved_tokens, retried_calls, input_tokens, output_tokens'

/** A non-negative integer column, or `undefined` for `NULL` or garbage. */
function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * What one row charges: its reported usage once settled with one, else its
 * reservation; plus its reservation once more for every retried call. An
 * estimate nobody took is unknown wherever it is needed.
 */
function chargeOf(row: SqlRow): BudgetAmount {
  const reserved = countOf(row['reserved_tokens'])
  const retries = countOf(row['retried_calls']) ?? 0
  const reservation = (times: number): BudgetAmount => {
    if (times === 0) return knownAmount(0)
    return reserved === undefined
      ? unknownAmount(`request "${String(row['request_key'])}" was reserved without a token estimate`)
      : knownAmount(reserved * times)
  }
  const input = countOf(row['input_tokens'])
  const output = countOf(row['output_tokens'])
  if (row['state'] === 'settled' && input !== undefined && output !== undefined) {
    return addAmounts(knownAmount(input + output), reservation(retries))
  }
  return reservation(1 + retries)
}

/**
 * One scope's consumption, summed from its rows.
 *
 * `steps` counts only the rows of the current attempt: the §30 step ceiling is
 * per attempt (`BudgetConsumption.steps`), so a retried task starts it over,
 * while its tokens keep counting against the task.
 */
function ledgerOf(scope: BudgetLedger['scope'], rows: readonly SqlRow[], attemptId: string): BudgetLedger {
  let tokens: BudgetAmount = knownAmount(0)
  let steps = 0
  for (const row of rows) {
    tokens = addAmounts(tokens, chargeOf(row))
    if (row['attempt_id'] === attemptId) steps += 1
  }
  return Object.freeze({
    scope,
    consumption: Object.freeze({ ...EMPTY_BUDGET_CONSUMPTION, tokens, steps }),
  })
}

/** A step coordinate DSH could have produced. */
function isStep(step: ModelRequestStep): boolean {
  return typeof step?.sessionId === 'string' && step.sessionId !== ''
    && Number.isSafeInteger(step.turn) && step.turn >= 0
    && Number.isSafeInteger(step.step) && step.step >= 0
}

/** The session and its ancestors, nearest first, without repeats or garbage. */
function chainOf(step: ModelRequestStep): readonly string[] {
  const chain: string[] = []
  for (const id of [step?.sessionId, ...(Array.isArray(step?.lineage) ? step.lineage : [])]) {
    if (typeof id === 'string' && id !== '' && !chain.includes(id)) chain.push(id)
  }
  return chain
}

/** Describe a thrown value without throwing. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A frozen refusal. */
function reject(reason: string, decision?: BudgetDecision): ModelRequestVerdict {
  return Object.freeze({ kind: 'reject', reason, ...(decision === undefined ? {} : { decision }) })
}

const PASS: ModelRequestVerdict = Object.freeze({ kind: 'pass' })

/**
 * Build the guard over the controller store.
 * @param deps - store, declared limits, clock.
 */
export function createModelRequestLedger(deps: ModelRequestLedgerDeps): ModelRequestLedger {
  const clock = deps.clock ?? systemClock
  /**
   * Sessions this process registered. A session in it is MyWork's even while
   * the store is closed or unreadable, so such a store rejects its steps
   * instead of passing them unguarded.
   */
  const registered = new Set<string>()
  const known = (chain: readonly string[]): boolean => chain.some(id => registered.has(id))

  function ownerOf(read: (sql: string, ...params: string[]) => SqlRow | undefined, chain: readonly string[]): SqlRow | undefined {
    for (const id of chain) {
      const row = read(`SELECT session_id, attempt_id, task_id, workspace_id FROM ${MODEL_SESSION_TABLE} WHERE session_id = ?`, id)
      if (row !== undefined) return row
    }
    return undefined
  }

  /** Apply one settlement statement to a recorded step; shared by usage and retries. */
  function onRow(step: ModelRequestStep, body: (tx: MyWorkTransaction, row: SqlRow, key: string) => ModelUsageSettlement): ModelUsageSettlement {
    const store = deps.store()
    if (store === undefined || !isStep(step)) return 'not-guarded'
    const key = modelRequestKey(step)
    return store.transaction(tx => {
      const row = tx.get(`SELECT state FROM ${MODEL_REQUEST_TABLE} WHERE request_key = ?`, key)
      return row === undefined ? 'not-guarded' : body(tx, row, key)
    })
  }

  return Object.freeze({
    register(sessionId: SessionId, attemptId: AttemptId): void {
      if (typeof sessionId !== 'string' || sessionId === '' || typeof attemptId !== 'string' || attemptId === '') {
        throw new TypeError('dsh-mywork: a session is registered with a session id and an attempt id')
      }
      const store = deps.store()
      if (store === undefined) throw new Error('dsh-mywork: the model-request book is not open, so the session cannot be guarded')
      store.transaction(tx => {
        const existing = tx.get(`SELECT attempt_id FROM ${MODEL_SESSION_TABLE} WHERE session_id = ?`, sessionId)
        if (existing !== undefined) {
          if (existing['attempt_id'] !== attemptId) {
            throw new Error(`dsh-mywork: session "${sessionId}" already runs attempt "${String(existing['attempt_id'])}"`)
          }
          return
        }
        const attempt = tx.get('SELECT task_id, workspace_id FROM attempt WHERE attempt_id = ?', attemptId)
        if (attempt === undefined) throw new Error(`dsh-mywork: no attempt "${attemptId}" owns session "${sessionId}"`)
        tx.run(
          `INSERT INTO ${MODEL_SESSION_TABLE} (session_id, attempt_id, task_id, workspace_id, registered_at) VALUES (?, ?, ?, ?, ?)`,
          sessionId, attemptId, String(attempt['task_id']), String(attempt['workspace_id']), clock.now(),
        )
      })
      registered.add(sessionId)
    },

    async preStep(step: ModelRequestStep, estimate: ModelRequestEstimate): Promise<ModelRequestVerdict> {
      const chain = chainOf(step)
      const store = deps.store()
      if (store === undefined) {
        return known(chain) ? reject('the model-request book is not open, so the step cannot be charged') : PASS
      }
      let owner: SqlRow | undefined
      try {
        owner = store.read(reader => ownerOf((sql, ...params) => reader.get(sql, ...params), chain))
      } catch (error) {
        return known(chain) ? reject(`the model-request book cannot be read: ${describe(error)}`) : PASS
      }
      if (owner === undefined) {
        return known(chain) ? reject('the session was registered by this process but its row is missing') : PASS
      }
      if (!isStep(step)) return reject('the step coordinates are not a turn and a step DSH could have produced')
      const ownerSessionId = String(owner['session_id'])
      const attemptId = String(owner['attempt_id'])
      const taskId = String(owner['task_id'])
      const workspaceId = String(owner['workspace_id'])
      // Every read that awaits happens here, before the transaction: a SQLite
      // transaction never spans I/O.
      let limits: BudgetLimits | undefined
      try {
        limits = await deps.limits(workspaceId)
      } catch (error) {
        return reject(`the declared limits of workspace "${workspaceId}" could not be read: ${describe(error)}`)
      }
      if (limits === undefined) return reject(`the declared limits of workspace "${workspaceId}" cannot be read`)
      let amount: BudgetAmount
      try {
        amount = await estimate()
      } catch (error) {
        amount = unknownAmount(`the step could not be measured: ${describe(error)}`)
      }
      if (amount?.kind !== 'known' && amount?.kind !== 'unknown') amount = unknownAmount('the step measurement is not an amount')
      const key = modelRequestKey(step)
      const now = clock.now()
      const dayStart = now - (now % DAY_MS)
      try {
        return store.transaction(tx => {
          if (tx.get(`SELECT request_key FROM ${MODEL_REQUEST_TABLE} WHERE request_key = ?`, key) !== undefined) {
            return Object.freeze({ kind: 'enter', repeated: true })
          }
          // A settled attempt has no more work to pay for: a session that outlived
          // its attempt is stopped at its next step instead of spending on its own.
          const attempt = tx.get('SELECT settled_at FROM attempt WHERE attempt_id = ?', attemptId)
          if (attempt === undefined || attempt['settled_at'] !== null) {
            return reject(`attempt "${attemptId}" of the session is ${attempt === undefined ? 'unknown' : 'already settled'}`)
          }
          const task = tx.all(`SELECT ${CHARGE_COLUMNS} FROM ${MODEL_REQUEST_TABLE} WHERE task_id = ?`, taskId)
          const day = tx.all(
            `SELECT ${CHARGE_COLUMNS} FROM ${MODEL_REQUEST_TABLE} WHERE workspace_id = ? AND reserved_at >= ?`, workspaceId, dayStart,
          )
          const decision = decideBudgetAdmission({
            limits: limits!,
            ledgers: [ledgerOf('task', task, attemptId), ledgerOf('workspace-day', day, attemptId)],
            request: { kind: 'step', tokens: amount },
          })
          if (decision.kind === 'refused') {
            const refusal = decision.refusal
            return reject(`§30 limit "${refusal.limit}" refused the step (${refusal.reason})`, decision)
          }
          tx.run(
            `INSERT INTO ${MODEL_REQUEST_TABLE} (request_key, session_id, owner_session_id, attempt_id, task_id, workspace_id,`
              + ' turn, step, state, reserved_tokens, reserved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            key, step.sessionId, ownerSessionId, attemptId, taskId, workspaceId, step.turn, step.step, 'reserved',
            amount.kind === 'known' ? Math.ceil(amount.value) : null, now,
          )
          return Object.freeze({ kind: 'enter', repeated: false })
        })
      } catch (error) {
        return reject(`the step could not be reserved: ${describe(error)}`)
      }
    },

    settle(step: ModelRequestStep, usage: unknown): ModelUsageSettlement {
      return onRow(step, (tx, row, key) => {
        if (row['state'] === 'settled') return 'already-settled'
        const tokens = readCallTokens(usage)
        const record = (usage !== null && typeof usage === 'object' ? usage : {}) as {
          readonly cacheReadTokens?: unknown
          readonly cacheWriteTokens?: unknown
        }
        tx.run(
          `UPDATE ${MODEL_REQUEST_TABLE} SET state = 'settled', input_tokens = ?, output_tokens = ?, cache_read_tokens = ?,`
            + ' cache_write_tokens = ?, settled_at = ? WHERE request_key = ? AND state = \'reserved\'',
          tokens.input.kind === 'known' ? tokens.input.value : null,
          tokens.output.kind === 'known' ? tokens.output.value : null,
          countOf(record.cacheReadTokens) ?? null,
          countOf(record.cacheWriteTokens) ?? null,
          clock.now(),
          key,
        )
        return 'settled'
      })
    },

    retried(step: ModelRequestStep): ModelUsageSettlement {
      return onRow(step, (tx, _row, key) => {
        tx.run(`UPDATE ${MODEL_REQUEST_TABLE} SET retried_calls = retried_calls + 1 WHERE request_key = ?`, key)
        return 'retry-counted'
      })
    },
  })
}

/** The decision a pre-step listener returns, as far as this guard reads it. */
interface PreStepAnswer {
  readonly kind: string
}

/** The host surface the guard listens on; a Cordis context satisfies it structurally. */
export interface ModelRequestHost {
  on(name: 'agent/pre-step', listener: (payload: unknown, next: () => Promise<PreStepAnswer>) => Promise<PreStepAnswer>): unknown
  on(name: 'session/event', listener: (session: unknown, event: unknown) => void): unknown
}

/** What the mounted guard reads besides the ledger. */
export interface ModelRequestMountDeps {
  /** The step's token estimate, measured from the platform session object. */
  readonly estimate: (session: unknown) => BudgetAmount
  /** Resolve a parent session by id, to walk a subagent's lineage. */
  readonly sessionById?: (sessionId: string) => unknown
  /** Where a refusal or a failed settlement is reported. */
  readonly warn?: (message: string) => void
}

/** The header fields of a platform session the guard reads. */
interface SessionHeaderView {
  readonly id?: unknown
  readonly origin?: unknown
  readonly parentSession?: unknown
}

/** The header of a platform session object, or `undefined`. */
function headerOf(session: unknown): SessionHeaderView | undefined {
  const header = (session as { readonly header?: unknown } | null | undefined)?.header
  return header !== null && typeof header === 'object' ? header as SessionHeaderView : undefined
}

/** The subagent ancestors of a session, nearest first; bounded and cycle-safe. */
function lineageOf(header: SessionHeaderView | undefined, sessionById: ((id: string) => unknown) | undefined): SessionId[] {
  const lineage: SessionId[] = []
  let current = header
  for (let depth = 0; depth < 64 && current?.origin === 'subagent' && typeof current.parentSession === 'string'; depth += 1) {
    const parent = current.parentSession as SessionId
    if (lineage.includes(parent)) break
    lineage.push(parent)
    current = sessionById === undefined ? undefined : headerOf(sessionById(parent))
  }
  return lineage
}

/** The turn and step a settlement event carries, or `undefined`. */
function positionOf(event: unknown): { readonly type: string; readonly turn: number; readonly step: number; readonly usage: unknown } | undefined {
  const record = event as { readonly type?: unknown; readonly data?: { readonly turn?: unknown; readonly step?: unknown; readonly usage?: unknown } } | null
  if (record === null || typeof record !== 'object' || typeof record.type !== 'string') return undefined
  const data = record.data
  if (data === null || typeof data !== 'object') return undefined
  if (typeof data.turn !== 'number' || typeof data.step !== 'number') return undefined
  return { type: record.type, turn: data.turn, step: data.step, usage: data.usage }
}

/**
 * Put the ledger in front of every model step of the host.
 *
 * The listener lets the rest of the waterfall decide first and charges only a
 * step the host would actually enter, so a step another plugin rejects reserves
 * nothing. A refusal is the waterfall's own `{ kind: 'reject' }`, which DSH ends
 * the turn on before the provider is called.
 * @param host - the context to listen on.
 * @param ledger - the guard and its book.
 * @param deps - the step estimate, the session resolver, the warning sink.
 */
export function mountModelRequestGuard(host: ModelRequestHost, ledger: ModelRequestLedger, deps: ModelRequestMountDeps): void {
  const warn = deps.warn ?? (() => {})
  host.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    const record = payload as { readonly agent?: { readonly session?: unknown }; readonly turn?: unknown; readonly step?: unknown } | null
    const session = record?.agent?.session
    const header = headerOf(session)
    const verdict = await ledger.preStep(
      {
        sessionId: header?.id as SessionId,
        turn: record?.turn as number,
        step: record?.step as number,
        lineage: lineageOf(header, deps.sessionById),
      },
      () => deps.estimate(session),
    )
    if (verdict.kind !== 'reject') return decision
    warn(`dsh-mywork: a model step of session "${String(header?.id)}" was refused: ${verdict.reason}`)
    return Object.freeze({ kind: 'reject' })
  })
  host.on('session/event', (session, event) => {
    const position = positionOf(event)
    if (position === undefined || (position.type !== 'assistant/message' && position.type !== 'assistant/attempt')) return
    const step = { sessionId: headerOf(session)?.id as SessionId, turn: position.turn, step: position.step }
    try {
      if (position.type === 'assistant/message') ledger.settle(step, position.usage)
      else ledger.retried(step)
    } catch (error) {
      warn(`dsh-mywork: the usage of step ${modelRequestKey(step)} could not be recorded: ${describe(error)}`)
    }
  })
}
