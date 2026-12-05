/**
 * The §30 guard in front of every model request of a MyWork session (T05-C).
 *
 * The admission gate decided once per attempt; a session then made as many
 * model calls as it liked, and the token meter could only say afterwards how
 * many it had made. This module closes the gap at the one place DSH lets a
 * plugin reserve a step — the `agent/pre-step` waterfall — and revalidates
 * the actual dispatch at `llm/stream`. Usage is recorded from the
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
 *   unmeasured.
 * - **A request is priced once, from the split the provider reported (T05-C
 *   tails).** The price of a settled request is computed from its stored
 *   input/output tokens and the rate of the route it ran on, and written into
 *   the row: a later change of the rate table cannot rewrite what a request
 *   already cost. A route with no configured rate is *unknown* cost, never a
 *   made-up zero, and a declared money limit then refuses the step as
 *   unverifiable.
 * - **A declared retry envelope is reserved before the first provider call
 *   (T05-C tails).** DSH may retry one provider call without telling this
 *   module in advance, so a deployment that declares `providerRetryEnvelope`
 *   reserves `(1 + envelope) × estimate` up front; the usage reported when the
 *   step settles replaces that reservation and releases the unused rest, while
 *   every retried call stays charged at the estimate. With no envelope declared
 *   the historical one-call behaviour is unchanged.
 * - **The workspace-day ledger is a projection, not a counter (T05-C tails).**
 *   After a settle or a retry the current UTC day is recomputed from the
 *   request rows and written into the declared workspace's `ledgers` column in
 *   the same transaction, where the existing §30 scheduler gate reads it. It is
 *   derived, so a restart can neither double nor lose it, and it never moves
 *   the declaration revision. Scheduler task and current-day budgets are also
 *   derived from the request book before claiming worker or review work.
 * - **The doctor reads and never writes.** {@link ModelRequestLedger.diagnostics}
 *   reports the book's state, the meter's availability, unknown usage, retries,
 *   tracked sessions and rate coverage in the canonical `DiagnosticReport`
 *   shape; an unavailable book is reported as unknown rather than as zero.
 * @module
 */

import {
  EMPTY_BUDGET_CONSUMPTION,
  type AttemptId,
  type BudgetAmount,
  type BudgetConsumption,
  type BudgetDecision,
  type BudgetLedger,
  type BudgetLimits,
  type ClockPort,
  type DiagnosticReport,
  type ModelRate,
  type ModelRateTable,
  type ModelRoute,
  type SessionId,
} from '@dsh-mywork/contracts'
import {
  addAmounts,
  decideBudgetAdmission,
  knownAmount,
  modelCallCost,
  modelRateOf,
  readCallTokens,
  systemClock,
  unknownAmount,
} from '@dsh-mywork/core'
import type { Migration, MigrationContext, MyWorkStore, MyWorkTransaction, SqlReader, SqlRow } from '@dsh-mywork/storage'

import { REVIEW_RUN_ID_PREFIX, REVIEW_RUN_LIVE_STATES, REVIEW_RUN_TABLE } from './review-run.ts'
import { workspaceFromRow } from './team-state.ts'
import { TEAM_WORKSPACE_FIELDS, TEAM_WORKSPACE_TABLE } from './team-state-schema.ts'
import { createModelRequestCalls, type ModelRequestCallIdentity, type ModelRequestCalls, type ModelRequestCallRecoveryProof } from './model-request-call.ts'

/** Journal name of the migration that creates the request tables. */
export const MODEL_REQUEST_SCHEMA_NAME = 'model-request'

/** Key the composition root requests the version under. */
export const MODEL_REQUEST_ALLOCATION_KEY = 'model-request'

/** Journal name of the migration that makes usage reports idempotent per event (T05-C review). */
export const MODEL_REQUEST_EVENTS_SCHEMA_NAME = 'model-request-events'

/** Key the composition root requests that version under. */
export const MODEL_REQUEST_EVENTS_ALLOCATION_KEY = 'model-request-events'

/** Journal name of the migration that prices a request and records its retry envelope (T05-C tails). */
export const MODEL_REQUEST_PRICING_SCHEMA_NAME = 'model-request-pricing'

/** Key the composition root requests that version under. */
export const MODEL_REQUEST_PRICING_ALLOCATION_KEY = 'model-request-pricing'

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

/**
 * The second request DDL: the position of the last session event a row
 * applied, so a report delivered twice is applied once while a later call of
 * the same step still counts; and whether any report of the row left a token
 * count unknown, which keeps the row's charge unknown for good.
 */
const MODEL_REQUEST_EVENTS_DDL = `
ALTER TABLE ${MODEL_REQUEST_TABLE} ADD COLUMN last_event_seq INTEGER CHECK (last_event_seq IS NULL OR last_event_seq >= 0);
ALTER TABLE ${MODEL_REQUEST_TABLE} ADD COLUMN usage_unknown INTEGER NOT NULL DEFAULT 0 CHECK (usage_unknown IN (0, 1));
`

/**
 * Build the event-position migration for the version the allocator handed out.
 * @param version - the allocated version.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createModelRequestEventsMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(`dsh-mywork: the model-request-events migration needs a positive allocated version, received ${String(version)}`)
  }
  return Object.freeze({
    version,
    name: MODEL_REQUEST_EVENTS_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(MODEL_REQUEST_EVENTS_DDL)
    },
  })
}

/**
 * The third request DDL, allocated at the tail of the allocator: the price of a
 * request and the retry envelope it was admitted against (T05-C tails).
 *
 * `route` is the `provider/model` the call ran on, recorded when it is known, so
 * the doctor can say which recorded routes the deployment's `modelRates` does not
 * price. `cost` is the settled price in the §30 cost unit, written once and never
 * recomputed: a later change of the rate table must not rewrite what a request
 * already cost. `cost_unknown` keeps an unpriced settled request unknown for good,
 * the same rule `usage_unknown` applies to tokens. `reserved_cost` is the
 * per-call upper bound reserved at admission — the charge of each retried call —
 * and `retry_envelope` is the number of calls the admission reserved room for,
 * kept on the row so a restart charges the envelope it admitted.
 */
const MODEL_REQUEST_PRICING_DDL = `
ALTER TABLE ${MODEL_REQUEST_TABLE} ADD COLUMN route TEXT;
ALTER TABLE ${MODEL_REQUEST_TABLE} ADD COLUMN retry_envelope INTEGER NOT NULL DEFAULT 0 CHECK (retry_envelope >= 0);
ALTER TABLE ${MODEL_REQUEST_TABLE} ADD COLUMN reserved_cost REAL CHECK (reserved_cost IS NULL OR reserved_cost >= 0);
ALTER TABLE ${MODEL_REQUEST_TABLE} ADD COLUMN cost REAL CHECK (cost IS NULL OR cost >= 0);
ALTER TABLE ${MODEL_REQUEST_TABLE} ADD COLUMN cost_unknown INTEGER NOT NULL DEFAULT 0 CHECK (cost_unknown IN (0, 1));
`

/**
 * Build the pricing migration for the version the allocator handed out.
 * @param version - the allocated version.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createModelRequestPricingMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(`dsh-mywork: the model-request-pricing migration needs a positive allocated version, received ${String(version)}`)
  }
  return Object.freeze({
    version,
    name: MODEL_REQUEST_PRICING_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(MODEL_REQUEST_PRICING_DDL)
    },
  })
}

export const MODEL_REQUEST_ACCOUNTING_SCHEMA_NAME = 'model-request-accounting'
export const MODEL_REQUEST_ACCOUNTING_ALLOCATION_KEY = 'model-request-accounting'

/** Preserve legacy evidence; only newly reserved rows assert cache-aware completeness. */
export function createModelRequestAccountingMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) throw new TypeError('model-request-accounting requires a positive allocated version')
  return Object.freeze({ version, name: MODEL_REQUEST_ACCOUNTING_SCHEMA_NAME, up(context: MigrationContext): void {
    context.exec(`ALTER TABLE model_request ADD COLUMN charge_semantics INTEGER NOT NULL DEFAULT 0 CHECK (charge_semantics IN (0, 1));
ALTER TABLE model_request ADD COLUMN total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0);
ALTER TABLE model_request ADD COLUMN usage_reports INTEGER NOT NULL DEFAULT 0 CHECK (usage_reports >= 0);`)
  } })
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
  /**
   * Position of the session event that reports on the step. A report at or
   * below the last position the row applied is a duplicate; without a position
   * only the first report of a step is applied.
   */
  readonly seq?: number
  /**
   * The route the step runs on, when the host knows it before the call: it
   * prices the reservation. A settlement may carry the route its
   * `request/context` event reported, which is the one the request actually ran on.
   */
  readonly route?: ModelRoute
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
export type ModelUsageSettlement = 'settled' | 'duplicate' | 'retry-counted' | 'not-guarded'

/** Everything the ledger reads. */
export interface ModelRequestLedgerDeps {
  readonly providerConcurrency?: Readonly<Record<string, number>>
  /** Production resolves the controller's durable leadership lease on every dispatch. */
  readonly canDispatch?: () => boolean
  readonly callCompletion?: (steps: readonly ModelRequestStep[]) => Promise<ReadonlySet<string>>
  /** The open controller store; absent while this controller does not lead. */
  readonly store: () => MyWorkStore | undefined
  /**
   * The declared §30 limits of one workspace, read inside the transaction that
   * reserves the step, so a limit changed concurrently is never decided on a
   * stale copy; `undefined` when the workspace declares none that can be read.
   */
  readonly limits: (workspaceId: string, reader: SqlReader) => BudgetLimits | undefined
  /** Time source of the rows and of the day window. */
  readonly clock?: ClockPort
  /**
   * Price of every route, from the deployment's validated `modelRates` table
   * (T05-C tails). Absent means this deployment prices no route: every request
   * then has an unknown cost rather than a free one.
   */
  readonly rates?: ModelRateTable
  /**
   * Provider calls one step may retry beyond the first, from the validated
   * `providerRetryEnvelope` (T05-C tails). A non-negative integer; absent means
   * the historical one-call step (`0`).
   */
  readonly retryEnvelope?: number
  /**
   * Whether the platform token meter is available right now. The doctor reports
   * this fact instead of assuming a meter exists; absent means the composition
   * did not probe it, and the doctor says so instead of reporting either answer.
   */
  readonly meterAvailable?: () => boolean
}

/**
 * The token estimate of the step about to run: the request plus its output
 * reserve. It is asked only for a guarded step. An unknown amount is a legal
 * answer and is charged as unknown; a throw is charged as unknown too.
 */
export type ModelRequestEstimate = () => BudgetAmount | Promise<BudgetAmount>

/** The guard and its durable book. */
export interface ModelRequestLedger {
  readonly calls: ModelRequestCalls
  budgetProjection(
    targets: readonly { readonly workspaceId: string; readonly taskId: string }[],
    workspaceIds?: readonly string[],
  ): ReturnType<typeof readModelRequestBudgetProjection>
  /** Guard stream calls even when no process-local step correlation survived. */
  guarded(step: ModelRequestStep): boolean
  recoverCalls(proof?: ModelRequestCallRecoveryProof): Promise<void>
  shutdown(): void
  /**
   * Record that a session runs one MyWork attempt. Called before the session's
   * prompt is admitted, so its first step is already guarded. Idempotent for the
   * same attempt; a session claimed by another attempt is refused.
   * @throws {Error} when the book is closed, the attempt is unknown, or the session is claimed.
   */
  register(sessionId: SessionId, attemptId: AttemptId): void
  /**
   * Record that a session runs one review (T05-D1). Its tokens are charged to the
   * reviewed task and workspace, its steps to the review run, and it is guarded
   * only while the run is under way.
   * @throws {Error} when the book is closed, the run is unknown or over, or the session is claimed.
   */
  registerReview(sessionId: SessionId, runId: string): void
  /** Decide one proposed step and reserve its estimate when it is admitted. */
  preStep(step: ModelRequestStep, estimate: ModelRequestEstimate): Promise<ModelRequestVerdict>
  /**
   * Record the usage one call of a step reported: the first replaces the
   * reservation, a later call of the same step adds to it.
   */
  settle(step: ModelRequestStep, usage: unknown): ModelUsageSettlement
  /** Count one provider call of a step that committed no message. */
  retried(step: ModelRequestStep): ModelUsageSettlement
  /**
   * Read-only doctor of this book and its meter (T05-C tails).
   *
   * It takes no lock and writes nothing: a closed or unreadable book is reported
   * as unknown rather than as zero rows, so "the doctor could not see" is never
   * read as "nothing happened". The canonical `DiagnosticReport` shape is the one
   * the task-graph doctor uses.
   */
  diagnostics(): readonly DiagnosticReport[]
}

/** The request key of one step. */
export function modelRequestKey(step: ModelRequestStep): string {
  return `${step.sessionId}:${step.turn}:${step.step}`
}

/** Milliseconds of one day; the `workspace-day` window is the UTC day of the step. */
const DAY_MS = 86_400_000

/** The columns every charge is computed from. */
const CHARGE_COLUMNS = 'request_key, attempt_id, state, reserved_tokens, retried_calls, input_tokens, output_tokens,'
  + ' usage_unknown, retry_envelope, reserved_cost, cost, cost_unknown, route, charge_semantics, total_tokens, usage_reports,'
  + ' (SELECT COUNT(*) FROM model_request_call c WHERE c.request_key = model_request.request_key) AS call_count,'
  + " (SELECT COUNT(*) FROM model_request_call c WHERE c.request_key = model_request.request_key AND c.state IN ('queued', 'active', 'unknown')) AS open_calls,"
  + " (SELECT COUNT(*) FROM model_request_call c WHERE c.request_key = model_request.request_key AND (c.state <> 'closed' OR c.outcome <> 'not-dispatched')) AS charged_calls"

function unusedReservation(row: SqlRow): boolean {
  return Number(row['call_count']) > 0 && row['charged_calls'] === 0 && (countOf(row['usage_reports']) ?? 0) === 0
    && (countOf(row['retried_calls']) ?? 0) === 0
}

function unreportedCalls(row: SqlRow): number {
  return Math.max(countOf(row['retried_calls']) ?? 0, (countOf(row['charged_calls']) ?? 0) - (countOf(row['usage_reports']) ?? 0))
}

function reservedCallsOf(row: SqlRow): number {
  const calls = countOf(row['charged_calls']) ?? 0
  const cancelled = Number(row['call_count']) > calls && row['open_calls'] === 0
  return Math.max(1 + (countOf(row['retry_envelope']) ?? 0), (countOf(row['retried_calls']) ?? 0) + (cancelled ? 0 : 1), calls)
}

function tokenAmount(value: number): BudgetAmount {
  return Number.isSafeInteger(value) && value >= 0 ? knownAmount(value) : unknownAmount('token charge overflow or invalid token estimate')
}

/** A non-negative integer column, or `undefined` for `NULL` or garbage. */
function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * A non-negative finite number column, or `undefined` for `NULL` or garbage.
 *
 * Costs are not integers: a per-token rate multiplies a token count into an
 * amount that has to keep its fractional part, or a ceiling would be compared
 * against a rounded-down spend.
 */
function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Whether a column holds an integer flag (SQLite `INTEGER` flag columns are 0/1). */
function flagOf(value: unknown): boolean {
  return value === 1
}

/**
 * Tokens one row charges.
 *
 * A settled row with a reported usage charges that usage; every retried call
 * adds one per-call estimate, because the failed call may have been billed and
 * reported nothing. A row still in flight charges the whole reservation the
 * admission made — which is the retry envelope, not one call, when a deployment
 * declared one — so a crash cannot release room the provider may have used.
 * An estimate nobody took is unknown wherever it is needed.
 */
function tokenChargeOf(row: SqlRow): BudgetAmount {
  const key = String(row['request_key'])
  if (row['charge_semantics'] !== 1) return unknownAmount(`request "${key}" has legacy token accounting of unproven completeness`)
  if (unusedReservation(row)) return knownAmount(0)
  if (flagOf(row['usage_unknown'])) {
    return unknownAmount(`request "${key}" reported a usage without a valid aggregate token count`)
  }
  const reserved = countOf(row['reserved_tokens'])
  const retries = unreportedCalls(row)
  const perCall = (times: number): BudgetAmount => {
    if (times === 0) return knownAmount(0)
    return reserved === undefined
      ? unknownAmount(`request "${key}" was reserved without a token estimate`)
      : tokenAmount(reserved * times)
  }
  const total = countOf(row['total_tokens'])
  if (row['state'] === 'settled' && total !== undefined) {
    const charge = addAmounts(knownAmount(total), perCall(retries))
    return charge.kind === 'known' ? tokenAmount(charge.value) : charge
  }
  return perCall(reservedCallsOf(row))
}

/**
 * Why a settled request has no price: its route was never recorded, or the
 * deployment's rate table does not price the route it ran on.
 */
function unpricedReasonOf(row: SqlRow): string {
  const key = String(row['request_key'])
  const route = typeof row['route'] === 'string' ? row['route'] : undefined
  return route === undefined || route === ''
    ? `request "${key}" has no recorded route, so it cannot be priced`
    : `no rate is configured for route "${route}"`
}

/**
 * Cost one row charges.
 *
 * A settled and priced row contributes the price recorded on it — never a price
 * recomputed from a later rate table. A settled row that could not be priced
 * stays unknown for good, with the reason. A row still in flight contributes the
 * per-call upper bound reserved at admission for the whole retry envelope, and
 * every retried call contributes one such per-call reservation, because a call
 * that reported no usage cannot be priced exactly.
 */
function costChargeOf(row: SqlRow): BudgetAmount {
  const key = String(row['request_key'])
  if (row['charge_semantics'] !== 1) return unknownAmount(`request "${key}" has legacy pricing of unproven completeness`)
  if (unusedReservation(row)) return knownAmount(0)
  const retries = unreportedCalls(row)
  const reservedCost = numberOf(row['reserved_cost'])
  const perCall = (times: number): BudgetAmount => {
    if (times === 0) return knownAmount(0)
    return reservedCost === undefined
      ? unknownAmount(`request "${key}" was reserved without a cost, so each retried call cannot be priced`)
      : Number.isFinite(reservedCost * times) ? knownAmount(reservedCost * times) : unknownAmount('reservation cost overflow')
  }
  if (row['state'] === 'settled') {
    const cost = numberOf(row['cost'])
    if (!flagOf(row['cost_unknown']) && cost !== undefined) return addAmounts(knownAmount(cost), perCall(retries))
    return unknownAmount(unpricedReasonOf(row))
  }
  return perCall(reservedCallsOf(row))
}

/** One route a persisted row names, or `undefined` when it names none. */
function routeOfKey(key: unknown): ModelRoute | undefined {
  if (typeof key !== 'string' || key === '') return undefined
  const slash = key.indexOf('/')
  if (slash <= 0 || slash === key.length - 1) return undefined
  return Object.freeze({ provider: key.slice(0, slash), model: key.slice(slash + 1) })
}

/**
 * A `{ provider, model }` record, when it names exactly one route.
 *
 * One parser for every surface that may hand a route in — a declared rate
 * entry, an `agent/options`, a `request/context` event — so the shape is decided
 * in exactly one place and the config helper can reuse it.
 * @param value - candidate route record.
 * @returns the frozen route, or `undefined` when the value is not one.
 */
export function routeOf(value: unknown): ModelRoute | undefined {
  const record = value as { readonly provider?: unknown; readonly model?: unknown } | null | undefined
  if (record === null || typeof record !== 'object') return undefined
  return typeof record.provider === 'string' && record.provider !== ''
    && typeof record.model === 'string' && record.model !== ''
    ? Object.freeze({ provider: record.provider, model: record.model })
    : undefined
}

/** The rate of one route, or `undefined` when this deployment prices no such route. */
function rateOf(rates: ModelRateTable | undefined, route: ModelRoute | undefined): ModelRate | undefined {
  if (rates === undefined || route === undefined) return undefined
  return modelRateOf(rates, route)
}

/**
 * The conservative per-call cost bound of a step estimate.
 *
 * The estimate is a single total with no input/output split, and the four bucket rates of
 * a route can differ, so the bound uses their maximum. A missing rate leaves
 * that bound unknown. It is an upper bound of a published price, never a price
 * invented for the admission: the real split arrives with the usage report and
 * replaces it at settle.
 */
function costBoundOf(tokens: number, route: ModelRoute | undefined, rates: ModelRateTable | undefined): BudgetAmount {
  if (tokens === 0) return knownAmount(0)
  if (route === undefined) {
    return unknownAmount('the route of the step is unknown, so its cost cannot be bounded')
  }
  const rate = rateOf(rates, route)
  if (rate === undefined) return unknownAmount(`no rate is configured for route "${route.provider}/${route.model}"`)
  if (rate.cacheReadPerToken === undefined || rate.cacheWritePerToken === undefined) return unknownAmount('cache rates are missing, so the cost cannot be bounded')
  const bound = tokens * Math.max(rate.inputPerToken, rate.outputPerToken, rate.cacheReadPerToken, rate.cacheWritePerToken)
  return Number.isFinite(bound) ? knownAmount(bound) : unknownAmount('reservation cost overflow')
}

/**
 * Price one reported usage from the route's current rate.
 *
 * This is exactly the §30 cost of one call: the stored input and output token
 * counts priced through the route's `ModelRate`. It is called once, when the
 * usage is recorded, and the number it returns is persisted, so the price never
 * moves again.
 */
function priceTokens(
  tokens: ReturnType<typeof readCallTokens>,
  route: ModelRoute | undefined,
  rates: ModelRateTable | undefined,
): BudgetAmount {
  if ([tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite].every(amount => amount.kind === 'known' && amount.value === 0)) return knownAmount(0)
  if (route === undefined) return unknownAmount('the request has no recorded route, so it cannot be priced')
  const rate = rateOf(rates, route)
  return modelCallCost(route, rate, tokens)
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
  let cost: BudgetAmount = knownAmount(0)
  let steps = 0
  for (const row of rows) {
    tokens = addAmounts(tokens, tokenChargeOf(row))
    cost = addAmounts(cost, costChargeOf(row))
    if (row['attempt_id'] === attemptId) steps += 1
  }
  return Object.freeze({
    scope,
    consumption: Object.freeze({ ...EMPTY_BUDGET_CONSUMPTION, tokens: tokens.kind === 'known' ? tokenAmount(tokens.value) : tokens, cost, steps }),
  })
}

/** The consumption the workspace-day projection records: today's rows, derived. */
function projectionConsumptionOf(rows: readonly SqlRow[]): BudgetConsumption {
  let tokens: BudgetAmount = knownAmount(0)
  let cost: BudgetAmount = knownAmount(0)
  for (const row of rows) {
    tokens = addAmounts(tokens, tokenChargeOf(row))
    cost = addAmounts(cost, costChargeOf(row))
  }
  return Object.freeze({ ...EMPTY_BUDGET_CONSUMPTION, tokens: tokens.kind === 'known' ? tokenAmount(tokens.value) : tokens, cost })
}

/** A batch projection of the spending authority; callers choose the transaction/snapshot. */
export function readModelRequestBudgetProjection(
  reader: SqlReader,
  targets: readonly { readonly workspaceId: string; readonly taskId: string }[],
  now: number,
  workspaceIds: readonly string[] = targets.map(target => target.workspaceId),
): { readonly tasks: ReadonlyMap<string, BudgetConsumption>; readonly workspaceDays: ReadonlyMap<string, BudgetConsumption> } {
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('budget projection needs a valid clock reading')
  const tasks = new Map<string, BudgetConsumption>()
  const workspaceDays = new Map<string, BudgetConsumption>()
  const ids = new Set([...workspaceIds, ...targets.map(target => target.workspaceId)])
  const dayStart = Math.floor(now / DAY_MS) * DAY_MS
  const rows = reader.all(`SELECT ${CHARGE_COLUMNS}, workspace_id, task_id, reserved_at FROM ${MODEL_REQUEST_TABLE}`)
  const taskRows = new Map<string, SqlRow[]>()
  const dayRows = new Map<string, SqlRow[]>()
  for (const target of targets) taskRows.set(JSON.stringify([target.workspaceId, target.taskId]), [])
  for (const row of rows) {
    const workspaceId = String(row['workspace_id'])
    taskRows.get(JSON.stringify([workspaceId, String(row['task_id'])]))?.push(row)
    if (ids.has(workspaceId) && Number(row['reserved_at']) >= dayStart && Number(row['reserved_at']) < dayStart + DAY_MS) {
      const day = dayRows.get(workspaceId) ?? []
      day.push(row)
      dayRows.set(workspaceId, day)
    }
  }
  for (const [key, task] of taskRows) tasks.set(key, projectionConsumptionOf(task))
  for (const id of ids) workspaceDays.set(id, projectionConsumptionOf(dayRows.get(id) ?? []))
  return Object.freeze({ tasks, workspaceDays })
}

/**
 * Recompute one workspace's current UTC day from the request rows and write it
 * into `team_workspace.ledgers`, in the transaction that changed those rows.
 *
 * The projection is a **derivation**, not a counter: it is recomputed from the
 * authoritative rows on every settle or retry, so a restart can neither double it
 * nor lose it, and it never touches the declaration revision. Only the
 * `workspace-day` scope is persisted here; task budgets are derived in scheduler
 * snapshots rather than persisted as another balance.
 *
 * A workspace row this module cannot read is left exactly as it is: rewriting a
 * document it cannot parse would destroy the evidence the doctor needs. A
 * composition without the team-state schema has nowhere to project, so nothing
 * happens — the request book never depends on the team tables.
 */
function projectWorkspaceDay(tx: MyWorkTransaction, workspaceId: string, now: number): void {
  if (tx.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", TEAM_WORKSPACE_TABLE) === undefined) return
  const row = tx.get(
    `SELECT ${TEAM_WORKSPACE_FIELDS.join(', ')} FROM ${TEAM_WORKSPACE_TABLE} WHERE workspace_id = ?`, workspaceId,
  )
  if (row === undefined) return
  let ledgers: readonly BudgetLedger[]
  try {
    ledgers = workspaceFromRow(row).ledgers
  } catch {
    return
  }
  const dayStart = now - (now % DAY_MS)
  const rows = tx.all(
    `SELECT ${CHARGE_COLUMNS} FROM ${MODEL_REQUEST_TABLE} WHERE workspace_id = ? AND reserved_at >= ? AND reserved_at < ?`,
    workspaceId, dayStart, dayStart + DAY_MS,
  )
  const projection: BudgetLedger = Object.freeze({
    scope: 'workspace-day',
    consumption: projectionConsumptionOf(rows),
  })
  const kept = ledgers.filter(ledger => ledger.scope !== 'workspace-day')
  tx.run(
    `UPDATE ${TEAM_WORKSPACE_TABLE} SET ledgers = ? WHERE workspace_id = ?`,
    JSON.stringify([...kept, projection]), workspaceId,
  )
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

/**
 * The durable call outcome of a thrown provider error. A host error that names
 * a stable code keeps it (`error:QUOTA`, `error:ACCOUNT_QUOTA`), so the doctor
 * can count quota failures from the call journal instead of guessing. Messages
 * and stacks never enter the column.
 */
function failureOutcome(error: unknown): string {
  try {
    const record = typeof error === 'object' && error !== null ? error as { readonly code?: unknown; readonly failure?: { readonly code?: unknown }; readonly cause?: { readonly code?: unknown } } : undefined
    const candidates = [record?.code, record?.failure?.code, record?.cause?.code]
    const code = candidates.find(candidate => typeof candidate === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(candidate))
    return typeof code === 'string' ? `error:${code}` : 'error'
  } catch {
    return 'error'
  }
}

/** A frozen refusal. */
function reject(reason: string, decision?: BudgetDecision): ModelRequestVerdict {
  return Object.freeze({ kind: 'reject', reason, ...(decision === undefined ? {} : { decision }) })
}

const PASS: ModelRequestVerdict = Object.freeze({ kind: 'pass' })

/** The fields a `ModelRate` entry declares; anything else is a typo, not a rate. */
const MODEL_RATE_FIELDS: readonly string[] = Object.freeze(['provider', 'model', 'inputPerToken', 'outputPerToken', 'cacheReadPerToken', 'cacheWritePerToken'])

/**
 * Validate one declared rate table: one rate per well-formed route, keyed
 * `provider/model`.
 *
 * The table is deployment configuration, so a typo must fail the mount rather
 * than silently leave a route unpriced: "$0.003" as a string, a negative rate, a
 * key that disagrees with the entry, or an unknown field are all refused here.
 * Exported because the controller row validates the same declaration before it
 * composes the ledger, and one validator is what keeps the two doors agreeing.
 * @param table - the declared table.
 * @returns the validated table, frozen.
 * @throws {TypeError} when any entry is malformed.
 */
export function readModelRates(table: ModelRateTable): ModelRateTable {
  if (table === null || typeof table !== 'object' || Array.isArray(table)) {
    throw new TypeError('dsh-mywork: modelRates must be an object keyed by "provider/model"')
  }
  const rates: Record<string, ModelRate> = {}
  for (const [key, rate] of Object.entries(table)) {
    if (rate === null || typeof rate !== 'object' || Array.isArray(rate)) {
      throw new TypeError(`dsh-mywork: modelRates["${key}"] must be a rate object`)
    }
    for (const field of Object.keys(rate)) {
      if (!MODEL_RATE_FIELDS.includes(field)) {
        throw new TypeError(`dsh-mywork: modelRates["${key}"] declares no rate field "${field}"`)
      }
    }
    const route = routeOf(rate)
    if (route === undefined) throw new TypeError(`dsh-mywork: modelRates["${key}"] must name both its provider and its model`)
    if (key !== `${route.provider}/${route.model}`) {
      throw new TypeError(`dsh-mywork: modelRates["${key}"] describes the route "${route.provider}/${route.model}"`)
    }
    for (const [name, value] of [
      ['inputPerToken', rate.inputPerToken],
      ['outputPerToken', rate.outputPerToken],
      ...(rate.cacheReadPerToken === undefined ? [] : [['cacheReadPerToken', rate.cacheReadPerToken] as const]),
      ...(rate.cacheWritePerToken === undefined ? [] : [['cacheWritePerToken', rate.cacheWritePerToken] as const]),
    ] as const) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new TypeError(`dsh-mywork: modelRates["${key}"].${name} must be a non-negative finite number, received ${JSON.stringify(value)}`)
      }
    }
    rates[key] = Object.freeze({
      provider: route.provider,
      model: route.model,
      inputPerToken: rate.inputPerToken,
      outputPerToken: rate.outputPerToken,
      ...(rate.cacheReadPerToken === undefined ? {} : { cacheReadPerToken: rate.cacheReadPerToken }),
      ...(rate.cacheWritePerToken === undefined ? {} : { cacheWritePerToken: rate.cacheWritePerToken }),
    })
  }
  return Object.freeze(rates)
}

/**
 * Validate the declared provider-retry envelope: an integer of at least zero,
 * absent meaning the historical one-call step.
 * @param value - the declared value, or `undefined` when the deployment declared none.
 * @returns the envelope in calls beyond the first.
 * @throws {TypeError} when the value is malformed — a typo must not silently read as "no retries".
 */
function requireRetryEnvelope(value: number | undefined): number {
  if (value === undefined) return 0
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`dsh-mywork: providerRetryEnvelope must be a non-negative integer, received ${JSON.stringify(value)}`)
  }
  return value
}

/** One `DiagnosticReport`, frozen. */
function report(check: string, severity: DiagnosticReport['severity'], detail: string): DiagnosticReport {
  return Object.freeze({ check, severity, detail })
}

/** What one reading of the book counts. */
interface BookCounts {
  /** Rows in the book. */
  readonly total: number
  /** Rows whose usage was reported. */
  readonly settled: number
  /** Rows whose usage has not arrived. */
  readonly reserved: number
  /** Rows a usage report left without a valid aggregate token count. */
  readonly usageUnknown: number
  /** Provider calls recorded as retried. */
  readonly retriedCalls: number
  /** Sessions the book tracks. */
  readonly sessions: number
  /** Rows on a recorded route the rate table does not price. */
  readonly unpricedRequests: number
  /** Rows with no recorded route at all. */
  readonly unrecordedRouteRequests: number
  /** Routes the deployment's rate table prices. */
  readonly configuredRates: number
}

/** Read every count the doctor reports in one read-only pass. */
function readBookCounts(reader: SqlReader, rates: ModelRateTable | undefined): BookCounts {
  let settled = 0
  let reserved = 0
  for (const row of reader.all(`SELECT state, COUNT(*) AS requests FROM ${MODEL_REQUEST_TABLE} GROUP BY state`)) {
    const count = countOf(row['requests']) ?? 0
    if (row['state'] === 'settled') settled += count
    else if (row['state'] === 'reserved') reserved += count
  }
  const usageUnknown = countOf(
    reader.get(`SELECT COUNT(*) AS requests FROM ${MODEL_REQUEST_TABLE} WHERE usage_unknown = 1 OR charge_semantics = 0`)?.requests,
  ) ?? 0
  const retriedCalls = countOf(
    reader.get(`SELECT COALESCE(SUM(retried_calls), 0) AS retries FROM ${MODEL_REQUEST_TABLE}`)?.retries,
  ) ?? 0
  const sessions = countOf(
    reader.get(`SELECT COUNT(*) AS sessions FROM ${MODEL_SESSION_TABLE}`)?.sessions,
  ) ?? 0
  let unpricedRequests = 0
  let unrecordedRouteRequests = 0
  for (const row of reader.all(`SELECT route, COUNT(*) AS requests FROM ${MODEL_REQUEST_TABLE} GROUP BY route`)) {
    const count = countOf(row['requests']) ?? 0
    const route = routeOfKey(row['route'])
    if (route === undefined) unrecordedRouteRequests += count
    else if (rateOf(rates, route) === undefined) unpricedRequests += count
  }
  return {
    total: settled + reserved,
    settled,
    reserved,
    usageUnknown,
    retriedCalls,
    sessions,
    unpricedRequests,
    unrecordedRouteRequests,
    configuredRates: rates === undefined ? 0 : Object.keys(rates).length,
  }
}

/**
 * Build the guard over the controller store.
 * @param deps - store, declared limits, clock, pricing, retry envelope, meter probe.
 */
export function createModelRequestLedger(deps: ModelRequestLedgerDeps): ModelRequestLedger {
  const clock = deps.clock ?? systemClock
  const rates = deps.rates === undefined ? undefined : readModelRates(deps.rates)
  const retryEnvelope = requireRetryEnvelope(deps.retryEnvelope)
  /**
   * Sessions this process registered. A session in it is MyWork's even while
   * the store is closed or unreadable, so such a store rejects its steps
   * instead of passing them unguarded.
   */
  const registered = new Set<string>()
  const known = (chain: readonly string[]): boolean => chain.some(id => registered.has(id))
  /**
   * Whether the sessions of live attempts were read back from the book. A
   * restarted controller registers nobody itself, so without this a session
   * it inherited would pass whenever the book is briefly closed.
   */
  let hydrated = false
  function hydrate(store: MyWorkStore): void {
    if (hydrated) return
    const rows = store.read(reader => reader.all(
      `SELECT s.session_id FROM ${MODEL_SESSION_TABLE} s JOIN attempt a ON a.attempt_id = s.attempt_id WHERE a.settled_at IS NULL`,
    ))
    for (const row of rows) registered.add(String(row['session_id']))
    // The reviewer sessions of runs still under way. The table exists wherever the
    // application composed the reviewer; a book without it has no review to read.
    const reviews = store.read(reader => {
      if (reader.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", REVIEW_RUN_TABLE) === undefined) return []
      return reader.all(
        `SELECT s.session_id FROM ${MODEL_SESSION_TABLE} s JOIN ${REVIEW_RUN_TABLE} r ON r.run_id = s.attempt_id`
          + ` WHERE r.state IN (${REVIEW_RUN_LIVE_STATES.map(() => '?').join(', ')})`,
        ...REVIEW_RUN_LIVE_STATES,
      )
    })
    for (const row of reviews) registered.add(String(row['session_id']))
    hydrated = true
  }

  function ownerOf(read: (sql: string, ...params: string[]) => SqlRow | undefined, chain: readonly string[]): SqlRow | undefined {
    for (const id of chain) {
      const row = read(`SELECT session_id, attempt_id, task_id, workspace_id FROM ${MODEL_SESSION_TABLE} WHERE session_id = ?`, id)
      if (row !== undefined) return row
    }
    return undefined
  }

  /**
   * Apply one report to a recorded step; shared by usage and retries. A report
   * at or below the last event position the row applied is a duplicate.
   */
  function onRow(
    step: ModelRequestStep,
    body: (tx: MyWorkTransaction, row: SqlRow, key: string, seq: number | null) => ModelUsageSettlement,
  ): ModelUsageSettlement {
    const store = deps.store()
    if (store === undefined || !isStep(step)) return 'not-guarded'
    const key = modelRequestKey(step)
    const seq = countOf(step.seq) ?? null
    return store.transaction(tx => {
      const row = tx.get(
        `SELECT state, last_event_seq, input_tokens, output_tokens, reserved_tokens, retried_calls, usage_unknown,`
          + ' retry_envelope, reserved_cost, cost, cost_unknown, route, workspace_id, total_tokens, usage_reports, charge_semantics, cache_read_tokens, cache_write_tokens'
          + ` FROM ${MODEL_REQUEST_TABLE} WHERE request_key = ?`, key,
      )
      if (row === undefined) return 'not-guarded'
      const last = countOf(row['last_event_seq'])
      if (seq !== null && last !== undefined && seq <= last) return 'duplicate'
      return body(tx, row, key, seq)
    })
  }

  const calls = createModelRequestCalls({
    store: deps.store, clock,
    ...(deps.providerConcurrency === undefined ? {} : { providerConcurrency: deps.providerConcurrency }),
    validateDispatch(tx, call): void {
      if (deps.canDispatch !== undefined && deps.canDispatch() !== true) throw new Error('dispatch controller leadership is no longer valid')
      const row = tx.get(`SELECT * FROM ${MODEL_REQUEST_TABLE} WHERE request_key = ?`, call.requestKey)
      if (row === undefined) throw new Error('dispatch has no confirmed durable reservation')
      const owner = String(row['attempt_id'])
      if (owner.startsWith(REVIEW_RUN_ID_PREFIX)) {
        const run = tx.get(`SELECT state, session_id FROM ${REVIEW_RUN_TABLE} WHERE run_id = ?`, owner)
        if (run === undefined || !(REVIEW_RUN_LIVE_STATES as readonly unknown[]).includes(run['state'])
          || typeof run['session_id'] !== 'string'
          || tx.get(`SELECT session_id FROM ${MODEL_SESSION_TABLE} WHERE session_id = ? AND attempt_id = ?`, run['session_id'], owner) === undefined) {
          throw new Error('dispatch review owner is no longer live or bound to this session')
        }
      } else {
        const attempt = tx.get('SELECT settled_at, state, lease_expires_at FROM attempt WHERE attempt_id = ?', owner)
        if (attempt === undefined || attempt['settled_at'] !== null || !['starting', 'running'].includes(String(attempt['state']))
          || Number(attempt['lease_expires_at']) <= clock.now()) throw new Error('dispatch attempt owner or lease is no longer live')
      }
      const limits = deps.limits(String(row['workspace_id']), tx)
      if (limits === undefined) throw new Error('dispatch limits cannot be read')
      const estimate = countOf(row['reserved_tokens'])
      const bound = estimate === undefined ? unknownAmount('dispatch token estimate unknown') : costBoundOf(estimate, call.route, rates)
      const before = numberOf(row['reserved_cost'])
      const dispatched = Number(tx.get('SELECT COUNT(*) AS n FROM model_request_call WHERE request_key = ? AND dispatched_at IS NOT NULL', call.requestKey)?.['n'])
      tx.run(`UPDATE ${MODEL_REQUEST_TABLE} SET route = ?, reserved_cost = ? WHERE request_key = ?`,
        `${call.route.provider}/${call.route.model}`, bound.kind === 'known' && (before !== undefined || dispatched === 0) ? Math.max(before ?? 0, bound.value) : null, call.requestKey)
      const workspaceId = String(row['workspace_id'])
      const task = tx.all(`SELECT ${CHARGE_COLUMNS} FROM ${MODEL_REQUEST_TABLE} WHERE workspace_id = ? AND task_id = ?`, workspaceId, String(row['task_id']))
      const dayStart = Math.floor(clock.now() / DAY_MS) * DAY_MS
      const day = tx.all(`SELECT ${CHARGE_COLUMNS} FROM ${MODEL_REQUEST_TABLE} WHERE workspace_id = ? AND reserved_at >= ? AND reserved_at < ?`, workspaceId, dayStart, dayStart + DAY_MS)
      const { maxAttempts: _attempts, maxReviewLoops: _reviews, maxPlannerCalls: _planner, maxSteps: _steps, ...spendLimits } = limits
      const verdict = decideBudgetAdmission({ limits: spendLimits,
        ledgers: [ledgerOf('task', task, owner), ledgerOf('workspace-day', day, owner)],
        request: { kind: 'attempt', tokens: knownAmount(0), cost: knownAmount(0) },
      })
      if (verdict.kind === 'refused') throw new Error(`dispatch budget refused: ${verdict.refusal.limit} (${verdict.refusal.reason})`)
    },
  })

  return Object.freeze({
    calls,
    budgetProjection(targets: readonly { readonly workspaceId: string; readonly taskId: string }[], workspaceIds?: readonly string[]) {
      const store = deps.store()
      if (store === undefined) throw new Error('model-request budget projection store is unavailable')
      return store.transaction(tx => readModelRequestBudgetProjection(tx, targets, clock.now(), workspaceIds))
    },
    guarded(step: ModelRequestStep): boolean {
      const chain = chainOf(step)
      if (known(chain)) return true
      const store = deps.store()
      if (store === undefined) return !hydrated
      try {
        hydrate(store)
        return known(chain) || store.read(reader => ownerOf((sql, ...params) => reader.get(sql, ...params), chain)) !== undefined
      } catch { return true }
    },
    async recoverCalls(proof?: ModelRequestCallRecoveryProof): Promise<void> {
      const store = deps.store()
      if (store === undefined) throw new Error('model-request recovery store is unavailable')
      hydrate(store)
      calls.recover(proof)
      if (deps.callCompletion === undefined) return
      const rows = store.read(reader => reader.all(
        `SELECT c.request_key, c.ordinal, r.session_id, r.turn, r.step FROM model_request_call c`
          + ` JOIN model_request r ON r.request_key = c.request_key WHERE c.state = 'unknown'`,
      ))
      if (rows.length === 0) return
      let completed: ReadonlySet<string>
      try {
        completed = await deps.callCompletion(rows.map(row => ({ sessionId: String(row['session_id']) as SessionId, turn: Number(row['turn']), step: Number(row['step']) })))
      } catch { return }
      if (deps.store() !== store) return
      const proven = new Set(rows.filter(row => completed.has(String(row['request_key']))).map(row => JSON.stringify([row['request_key'], row['ordinal']])))
      if (proven.size === 0) return
      // Capture ordinals before asynchronous inspection so a later retry cannot inherit old proof.
      calls.recover({ isComplete: call => proven.has(JSON.stringify([call.requestKey, call.ordinal])) })
    },
    shutdown(): void { calls.shutdown() },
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

    registerReview(sessionId: SessionId, runId: string): void {
      if (typeof sessionId !== 'string' || sessionId === '' || typeof runId !== 'string' || !runId.startsWith(REVIEW_RUN_ID_PREFIX)) {
        throw new TypeError('dsh-mywork: a reviewer session is registered with a session id and a review run id')
      }
      const store = deps.store()
      if (store === undefined) throw new Error('dsh-mywork: the model-request book is not open, so the session cannot be guarded')
      store.transaction(tx => {
        const existing = tx.get(`SELECT attempt_id FROM ${MODEL_SESSION_TABLE} WHERE session_id = ?`, sessionId)
        if (existing !== undefined) {
          if (existing['attempt_id'] !== runId) {
            throw new Error(`dsh-mywork: session "${sessionId}" already runs "${String(existing['attempt_id'])}"`)
          }
          return
        }
        const run = tx.get(`SELECT task_id, workspace_id, state FROM ${REVIEW_RUN_TABLE} WHERE run_id = ?`, runId)
        if (run === undefined || !(REVIEW_RUN_LIVE_STATES as readonly unknown[]).includes(run['state'])) {
          throw new Error(`dsh-mywork: no review run "${runId}" under way owns session "${sessionId}"`)
        }
        tx.run(
          `INSERT INTO ${MODEL_SESSION_TABLE} (session_id, attempt_id, task_id, workspace_id, registered_at) VALUES (?, ?, ?, ?, ?)`,
          sessionId, runId, String(run['task_id']), String(run['workspace_id']), clock.now(),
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
        hydrate(store)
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
      registered.add(ownerSessionId)
      registered.add(step.sessionId)
      // The one read that awaits happens here, before the transaction: a SQLite
      // transaction never spans I/O.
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
      // T05-C tails: the step route prices the reservation; the declared retry
      // envelope is reserved before the first provider call. With no envelope the
      // historical one-call valuation is kept unchanged.
      const route = routeOf(step.route)
      const estimateValue = amount.kind === 'known' ? Math.ceil(amount.value) : undefined
      const perCallTokens = estimateValue !== undefined && Number.isSafeInteger(estimateValue) && estimateValue >= 0 ? estimateValue : undefined
      const admittedTokens = perCallTokens === undefined
        ? amount.kind === 'unknown' ? amount : unknownAmount('the step estimate is not a safe nonnegative token count')
        : tokenAmount(perCallTokens * (1 + retryEnvelope))
      const perCallCost = perCallTokens === undefined
        ? unknownAmount(`the step estimate of "${key}" is unknown, so its cost cannot be bounded`)
        : costBoundOf(perCallTokens, route, rates)
      const costValue = perCallCost.kind === 'known' ? perCallCost.value * (1 + retryEnvelope) : undefined
      const requestedCost = costValue === undefined ? perCallCost
        : Number.isFinite(costValue) ? knownAmount(costValue) : unknownAmount('retry reservation cost overflow')
      try {
        return store.transaction(tx => {
          // A settled attempt has no more work to pay for: a session that outlived
          // its attempt is stopped at its next step — a repeated one included —
          // instead of spending on its own. A reviewer session is held to its review
          // run the same way: once the verdict is in, or the run failed, it is over.
          if (attemptId.startsWith(REVIEW_RUN_ID_PREFIX)) {
            const run = tx.get(`SELECT state FROM ${REVIEW_RUN_TABLE} WHERE run_id = ?`, attemptId)
            if (run === undefined || !(REVIEW_RUN_LIVE_STATES as readonly unknown[]).includes(run['state'])) {
              return reject(`review run "${attemptId}" of the session is ${run === undefined ? 'unknown' : `"${String(run['state'])}"`}`)
            }
          } else {
            const attempt = tx.get('SELECT settled_at FROM attempt WHERE attempt_id = ?', attemptId)
            if (attempt === undefined || attempt['settled_at'] !== null) {
              return reject(`attempt "${attemptId}" of the session is ${attempt === undefined ? 'unknown' : 'already settled'}`)
            }
          }
          if (tx.get(`SELECT request_key FROM ${MODEL_REQUEST_TABLE} WHERE request_key = ?`, key) !== undefined) {
            return Object.freeze({ kind: 'enter', repeated: true })
          }
          let limits: BudgetLimits | undefined
          try {
            limits = deps.limits(workspaceId, tx)
          } catch (error) {
            return reject(`the declared limits of workspace "${workspaceId}" could not be read: ${describe(error)}`)
          }
          if (limits === undefined) return reject(`the declared limits of workspace "${workspaceId}" cannot be read`)
          const task = tx.all(`SELECT ${CHARGE_COLUMNS} FROM ${MODEL_REQUEST_TABLE} WHERE workspace_id = ? AND task_id = ?`, workspaceId, taskId)
          const day = tx.all(
            `SELECT ${CHARGE_COLUMNS} FROM ${MODEL_REQUEST_TABLE} WHERE workspace_id = ? AND reserved_at >= ? AND reserved_at < ?`, workspaceId, dayStart, dayStart + DAY_MS,
          )
          const decision = decideBudgetAdmission({
            limits,
            ledgers: [ledgerOf('task', task, attemptId), ledgerOf('workspace-day', day, attemptId)],
            request: { kind: 'step', tokens: admittedTokens, cost: requestedCost },
          })
          if (decision.kind === 'refused') {
            const refusal = decision.refusal
            return reject(`§30 limit "${refusal.limit}" refused the step (${refusal.reason})`, decision)
          }
          tx.run(
            `INSERT INTO ${MODEL_REQUEST_TABLE} (request_key, session_id, owner_session_id, attempt_id, task_id, workspace_id,`
              + ' turn, step, state, reserved_tokens, reserved_at, route, retry_envelope, reserved_cost, charge_semantics)'
              + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
            key, step.sessionId, ownerSessionId, attemptId, taskId, workspaceId, step.turn, step.step, 'reserved',
            perCallTokens ?? null, now,
            route === undefined ? null : `${route.provider}/${route.model}`,
            retryEnvelope,
            perCallCost.kind === 'known' ? perCallCost.value : null,
          )
          // A subagent is bound to the attempt the first time it is seen, so its
          // own subagents stay guarded after it leaves the host's session table.
          if (step.sessionId !== ownerSessionId) {
            tx.run(
              `INSERT OR IGNORE INTO ${MODEL_SESSION_TABLE} (session_id, attempt_id, task_id, workspace_id, registered_at)`
                + ' VALUES (?, ?, ?, ?, ?)',
              step.sessionId, attemptId, taskId, workspaceId, now,
            )
          }
          return Object.freeze({ kind: 'enter', repeated: false })
        })
      } catch (error) {
        return reject(`the step could not be reserved: ${describe(error)}`)
      }
    },

    settle(step: ModelRequestStep, usage: unknown): ModelUsageSettlement {
      const route = routeOf(step.route)
      return onRow(step, (tx, row, key, seq) => {
        // Without an event position only the first report is known to be new.
        if (seq === null && row['state'] === 'settled') return 'duplicate'
        const tokens = readCallTokens(usage)
        const hadReports = row['state'] === 'settled'
        const add = (before: unknown, value: number | null): number | null =>
          value === null || (hadReports && before === null) ? null : (countOf(before) ?? 0) + value
        const input = tokens.input.kind === 'known' ? tokens.input.value : null
        const output = tokens.output.kind === 'known' ? tokens.output.value : null
        // Aggregate completeness governs tokens; split completeness independently governs price.
        const incomplete = tokens.total.kind === 'unknown' || row['charge_semantics'] !== 1 ? 1 : 0
        const totalInput = add(row['input_tokens'], input)
        const totalOutput = add(row['output_tokens'], output)
        // T05-C tails (review fix F1): each report's **own** split is priced once,
        // at the route and rate in force when it arrives, and the price is
        // accumulated — never recomputed from the row's cumulative tokens. A later
        // report (a second call of the step, or a replay after a restart) therefore
        // cannot reprice tokens already priced: a rate-table change or a different
        // route affects only the tokens that report carries.
        const settledRoute = route ?? routeOfKey(row['route'])
        const priced = priceTokens(tokens, settledRoute, rates)
        // A row that already recorded tokens but no price was settled before this
        // book priced anything. Its earlier tokens cannot be priced without
        // inventing a rate, so the row's cost becomes unknown for good instead of
        // letting a newly priced delta make the unpriced part look absent.
        const unpricedBefore = numberOf(row['cost']) === undefined && !flagOf(row['cost_unknown'])
          && (countOf(row['input_tokens']) ?? 0) + (countOf(row['output_tokens']) ?? 0) > 0
        const costUnknown = row['charge_semantics'] !== 1 || unpricedBefore || priced.kind === 'unknown' ? 1 : 0
        const cost = priced?.kind === 'known'
          ? (numberOf(row['cost']) ?? 0) + priced.value
          : numberOf(row['cost']) ?? null
        const total = tokens.total.kind === 'known'
          ? addAmounts(knownAmount(countOf(row['total_tokens']) ?? 0), tokens.total)
          : tokens.total
        const totalValue = total.kind === 'known' && Number.isSafeInteger(total.value) ? total.value : null
        tx.run(
          `UPDATE ${MODEL_REQUEST_TABLE} SET state = 'settled', input_tokens = ?, output_tokens = ?,`
            + ' cache_read_tokens = ?, cache_write_tokens = ?,'
            + ' usage_unknown = MAX(usage_unknown, ?), last_event_seq = COALESCE(?, last_event_seq), settled_at = ?,'
            + ' route = COALESCE(?, route), cost = ?, cost_unknown = MAX(cost_unknown, ?), total_tokens = ?, usage_reports = usage_reports + 1'
            + ' WHERE request_key = ?',
          totalInput,
          totalOutput,
          add(row['cache_read_tokens'], tokens.cacheRead.kind === 'known' ? tokens.cacheRead.value : null),
          add(row['cache_write_tokens'], tokens.cacheWrite.kind === 'known' ? tokens.cacheWrite.value : null),
          totalValue === null ? 1 : incomplete,
          seq,
          clock.now(),
          // The row names the route the latest priced report used (review fix F5):
          // an observed settle route wins over the advisory admission route.
          settledRoute === undefined ? null : `${settledRoute.provider}/${settledRoute.model}`,
          cost !== null && Number.isFinite(cost) ? cost : null,
          cost !== null && !Number.isFinite(cost) ? 1 : costUnknown,
          totalValue,
          key,
        )
        // §30 projection (T05-C tails): in the same transaction, the workspace's
        // current day is re-derived from the rows so the scheduler's existing
        // `budgetVerdict` sees the spend without a second counter.
        try {
          projectWorkspaceDay(tx, String(row['workspace_id']), clock.now())
        } catch {
          // A projection that cannot be written must not lose the usage that was
          // just recorded: the rows stay the source of truth and the next settle
          // derives the day again.
        }
        return 'settled'
      })
    },

    retried(step: ModelRequestStep): ModelUsageSettlement {
      return onRow(step, (tx, row, key, seq) => {
        const lastCall = tx.get('SELECT outcome FROM model_request_call WHERE request_key = ? ORDER BY ordinal DESC LIMIT 1', key)
        if (lastCall?.['outcome'] === 'not-dispatched') {
          tx.run(`UPDATE ${MODEL_REQUEST_TABLE} SET last_event_seq = COALESCE(?, last_event_seq) WHERE request_key = ?`, seq, key)
          return 'not-guarded'
        }
        tx.run(
          `UPDATE ${MODEL_REQUEST_TABLE} SET retried_calls = retried_calls + 1, last_event_seq = COALESCE(?, last_event_seq)`
            + ' WHERE request_key = ?',
          seq, key,
        )
        // A retried call raises the charge of its step by one estimate, so the
        // projected workspace day moves with it.
        try {
          projectWorkspaceDay(tx, String(row['workspace_id']), clock.now())
        } catch {
          // Same rule as a settle: the retry is recorded even if the projection fails.
        }
        return 'retry-counted'
      })
    },

    diagnostics(): readonly DiagnosticReport[] {
      const store = deps.store()
      if (store === undefined) {
        return Object.freeze([
          report('model-request.book', 'warning', 'unknown: the model-request book is closed'),
          meterReport(),
        ])
      }
      let counts: BookCounts
      try {
        counts = store.read(reader => readBookCounts(reader, rates))
      } catch (error) {
        return Object.freeze([
          report('model-request.book', 'error', `unknown: the model-request book could not be read: ${describe(error)}`),
          meterReport(),
        ])
      }
      const reports: DiagnosticReport[] = [
        report('model-request.book', 'ok', `open; requests: ${counts.total} (settled: ${counts.settled}, reserved: ${counts.reserved})`),
        meterReport(),
        counts.usageUnknown === 0
          ? report('model-request.usage', 'ok', 'no request left a token count unknown')
          : report('model-request.usage', 'warning', `requests with an unknown token count: ${counts.usageUnknown}`),
        counts.retriedCalls === 0
          ? report('model-request.retries', 'ok', 'no provider call was retried')
          : report('model-request.retries', 'warning', `retried provider calls charged at the step estimate: ${counts.retriedCalls}`),
        report('model-request.sessions', 'ok', `tracked sessions: ${counts.sessions}`),
        counts.unpricedRequests === 0 && counts.unrecordedRouteRequests === 0
          ? report('model-request.rates', 'ok', `rates configured: ${counts.configuredRates}; every recorded route is priced`)
          : report(
              'model-request.rates',
              'warning',
              `rates configured: ${counts.configuredRates}; requests on an unpriced route: ${counts.unpricedRequests};`
                + ` requests without a recorded route: ${counts.unrecordedRouteRequests}`,
            ),
      ]
      const execution = calls.diagnostics()
      reports.push(report('model-request.wall-time', execution.wallTimeComplete ? 'ok' : 'warning',
        execution.available ? `call wall-time ${execution.wallTimeComplete ? 'complete' : 'unknown or incomplete'}` : 'unknown: call journal unavailable'))
      reports.push(!execution.available
        ? report('model-request.quota', 'warning', 'unknown: call journal unavailable')
        : execution.quotaFailures === 0
          ? report('model-request.quota', 'ok', 'no quota failure observed in the call journal')
          : report('model-request.quota', 'warning',
              `quota failures: ${execution.quotaFailures}; last at ${execution.lastQuotaFailureAt ?? 'unknown'}`))
      for (const provider of execution.providers) {
        reports.push(report(`model-request.provider.${provider.provider}`, provider.unknown > 0 ? 'warning' : 'ok',
          `configured: ${provider.configured ?? 'unlimited'}; enforced: ${provider.enforced}; active: ${provider.active}; queued: ${provider.queued}; unknown: ${provider.unknown}; peak: ${provider.peakConcurrency}`))
      }
      if (execution.providers.length === 0) reports.push(report('model-request.provider-concurrency', 'ok', 'configured: none; enforced: false; no provider calls observed'))
      return Object.freeze(reports)
    },
  })

  /** Whether the host currently provides a token meter, as the deployment's probe says. */
  function meterReport(): DiagnosticReport {
    const probe = deps.meterAvailable
    if (probe === undefined) {
      return report('model-request.meter', 'warning', 'unknown: this composition does not probe the token meter')
    }
    let available = false
    try {
      available = probe() === true
    } catch {
      available = false
    }
    return available
      ? report('model-request.meter', 'ok', 'the token meter is available')
      : report(
          'model-request.meter',
          'warning',
          'the token meter is unavailable: a step cannot be measured, and a declared token limit refuses as unverifiable',
        )
  }
}

/** The decision a pre-step listener returns, as far as this guard reads it. */
interface PreStepAnswer {
  readonly kind: string
}

/** The host surface the guard listens on; a Cordis context satisfies it structurally. */
export interface ModelRequestHost {
  on(name: 'agent/pre-step', listener: (payload: unknown, next: () => Promise<PreStepAnswer>) => Promise<PreStepAnswer>): unknown
  on(name: 'session/event', listener: (session: unknown, event: unknown) => void): unknown
  on(name: 'llm/stream', listener: (options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>, options?: { readonly global: boolean; readonly prepend: boolean }): unknown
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

/**
 * The route the platform says an agent's requests use, when its options name one.
 *
 * This is the best the pre-step hook offers: the frozen call configuration is
 * resolved later (`agent/request`), which this module does not hook. The pre-step route is
 * advisory; the llm/stream boundary revalidates the actual route before dispatch; the price written at settle uses the route the
 * durable `request/context` event reports.
 */
function routeOfAgent(agent: unknown): ModelRoute | undefined {
  return routeOf((agent as { readonly options?: unknown } | null | undefined)?.options)
}

/** How many sessions' current routes a mounted guard keeps at most. */
const ROUTE_MEMORY_LIMIT = 1_024

/**
 * Remember one session's current route, bounded so a long-lived host cannot grow
 * this map forever. The map holds only the route of the latest `request/context`
 * event: it is a hint for pricing a settlement, never a counter.
 */
function rememberRoute(routes: Map<string, ModelRoute>, sessionId: string, route: ModelRoute): void {
  routes.delete(sessionId)
  routes.set(sessionId, route)
  if (routes.size > ROUTE_MEMORY_LIMIT) {
    const oldest = routes.keys().next().value
    if (oldest !== undefined) routes.delete(oldest)
  }
}

/** The subagent ancestors of a session, nearest first; bounded and cycle-safe. */
function lineageOf(header: SessionHeaderView | undefined, sessionById: ((id: string) => unknown) | undefined): SessionId[] {
  const lineage: SessionId[] = []
  let current = header
  for (let depth = 0; depth < 64 && current?.origin === 'subagent' && typeof current.parentSession === 'string'; depth += 1) {
    const parent = current.parentSession as SessionId
    if (lineage.includes(parent)) break
    lineage.push(parent)
    try {
      current = sessionById === undefined ? undefined : headerOf(sessionById(parent))
    } catch {
      // A parent the host cannot hand out ends the walk; what was read is kept.
      current = undefined
    }
  }
  return lineage
}

/** The turn and step a settlement event carries, or `undefined`. */
function positionOf(event: unknown): {
  readonly type: string
  readonly turn: number
  readonly step: number
  readonly usage: unknown
  readonly seq?: number
} | undefined {
  const record = event as {
    readonly type?: unknown
    readonly seq?: unknown
    readonly data?: { readonly turn?: unknown; readonly step?: unknown; readonly usage?: unknown }
  } | null
  if (record === null || typeof record !== 'object' || typeof record.type !== 'string') return undefined
  const data = record.data
  if (data === null || typeof data !== 'object') return undefined
  if (typeof data.turn !== 'number' || typeof data.step !== 'number') return undefined
  const seq = countOf(record.seq)
  return { type: record.type, turn: data.turn, step: data.step, usage: data.usage, ...(seq === undefined ? {} : { seq }) }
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
  // A warning sink that throws must not take the host's waterfall down with it.
  const warn = (message: string): void => {
    try { deps.warn?.(message) } catch { /* the refusal itself still stands */ }
  }
  /**
   * Route of each session, from its latest durable `request/context` event. A
   * settlement is priced with the route the request actually ran on; the map is a
   * bounded hint, and a settlement whose session has no hint falls back to the
   * route the reservation recorded.
   */
  const routes = new Map<string, ModelRoute>()
  const positions = new Map<string, ModelRequestStep>()
  host.on('agent/pre-step', async (payload, next) => {
    const record = payload as {
      readonly agent?: { readonly session?: unknown; readonly options?: unknown }
      readonly turn?: unknown
      readonly step?: unknown
    } | null
    const session = record?.agent?.session
    const header = headerOf(session)
    if (typeof header?.id === 'string') positions.delete(header.id)
    // Middleware may make auxiliary requests while next() runs; none may borrow the old step.
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    const route = routeOfAgent(record?.agent)
    let verdict: ModelRequestVerdict
    try {
      verdict = await ledger.preStep(
        {
          sessionId: header?.id as SessionId,
          turn: record?.turn as number,
          step: record?.step as number,
          lineage: lineageOf(header, deps.sessionById),
          ...(route === undefined ? {} : { route }),
        },
        () => deps.estimate(session),
      )
    } catch (error) {
      // The ledger answers every doubt itself; a throw here is a defect, and a
      // step nobody could check does not reach the provider.
      verdict = reject(`the step could not be checked: ${describe(error)}`)
    }
    if (verdict.kind !== 'reject') {
      if (verdict.kind === 'enter' && typeof header?.id === 'string') {
        positions.set(header.id, { sessionId: header.id as SessionId, turn: record?.turn as number, step: record?.step as number })
        if (positions.size > ROUTE_MEMORY_LIMIT) {
          const oldest = positions.keys().next().value
          if (oldest !== undefined) positions.delete(oldest)
        }
      }
      return decision
    }
    warn(`dsh-mywork: a model step of session "${String(header?.id)}" was refused: ${verdict.reason}`)
    return Object.freeze({ kind: 'reject' })
  })
  host.on('llm/stream', async function* (options, next) {
    const request = options as { readonly sessionId?: unknown; readonly signal?: AbortSignal; readonly purpose?: unknown } | null
    const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : undefined
    if (sessionId === undefined) { yield* next(); return }
    const session = deps.sessionById?.(sessionId)
    const lineage = lineageOf(headerOf(session), deps.sessionById)
    const position = positions.get(sessionId)
    const guarded = ledger.guarded({ sessionId: sessionId as SessionId, turn: -1, step: -1, lineage })
    if (!guarded) { yield* next(); return }
    if (request?.purpose !== undefined) throw new Error('dsh-mywork: auxiliary model request has no independent budget reservation')
    if (position === undefined) throw new Error('dsh-mywork: model dispatch has no agent step coordinates or durable reservation')
    const route = routeOf(options)
    if (route === undefined) throw new Error('dsh-mywork: model dispatch has no actual provider/model route')
    await ledger.recoverCalls()
    const identity: ModelRequestCallIdentity = ledger.calls.queue({ requestKey: modelRequestKey(position), route,
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
    })
    let outcome = 'cancelled'
    try {
      await ledger.calls.acquire(identity, request?.signal)
      if (request?.signal?.aborted) { outcome = 'not-dispatched'; return }
      // Pricing settlement uses the dispatch route even if request/context is absent.
      rememberRoute(routes, sessionId, route)
      for await (const chunk of next()) {
        const finish = chunk as {
          readonly type?: unknown
          readonly reason?: {
            readonly kind?: unknown
            readonly code?: unknown
            readonly failure?: { readonly code?: unknown }
            readonly cause?: { readonly code?: unknown }
          }
        } | null
        if (finish?.type === 'finish') {
          // DSH reports provider failures as a finish chunk with
          // `reason.kind === 'error'` and the code under `reason.failure.code`.
          // A thrown error is not the only quota path; keep both producers.
          const kind = finish.reason?.kind
          outcome = kind === 'error'
            ? failureOutcome(finish.reason)
            : typeof kind === 'string' ? kind : 'completed'
        }
        yield chunk
      }
      if (outcome === 'cancelled') outcome = request?.signal?.aborted ? 'aborted' : 'completed'
    } catch (error) {
      outcome = request?.signal?.aborted ? 'aborted' : failureOutcome(error)
      throw error
    } finally {
      try { ledger.calls.close(identity, outcome) } catch (error) { warn(`dsh-mywork: call completion is unknown: ${describe(error)}`) }
    }
  }, { global: true, prepend: true })
  host.on('session/event', (session, event) => {
    try {
      const header = headerOf(session)
      const sessionId = typeof header?.id === 'string' ? header.id : undefined
      // The durable route of the request: `request/context` is logged before the
      // request dispatches, so the settlement that follows is priced on it. Only
      // that event type is read — another event carrying provider/model fields is
      // not a route statement.
      const record = event as { readonly type?: unknown; readonly data?: unknown } | null | undefined
      if (record?.type === 'turn/end' && sessionId !== undefined) positions.delete(sessionId)
      const context = record?.type === 'request/context' ? routeOf(record.data) : undefined
      if (context !== undefined && sessionId !== undefined) rememberRoute(routes, sessionId, context)
      const position = positionOf(event)
      if (position === undefined || (position.type !== 'assistant/message' && position.type !== 'assistant/attempt')) return
      const route = sessionId === undefined ? undefined : routes.get(sessionId)
      const step = {
        sessionId: sessionId as SessionId,
        turn: position.turn,
        step: position.step,
        ...(position.seq === undefined ? {} : { seq: position.seq }),
        ...(route === undefined ? {} : { route }),
      }
      try {
        if (position.type === 'assistant/message') ledger.settle(step, position.usage)
        else ledger.retried(step)
      } catch (error) {
        warn(`dsh-mywork: the usage of step ${modelRequestKey(step)} could not be recorded: ${describe(error)}`)
      }
    } catch {
      // An event this guard cannot read is not the host's problem.
    }
  })
}
