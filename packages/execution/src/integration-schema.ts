/**
 * The integration ledger: one row per integration operation, keyed by the
 * operation that asked for it (architecture §9, §19, §48; MW-025, E-28).
 *
 * §9 states that the Task Graph and MyWork DB share no transaction, so every
 * cross-store step is a saga plus idempotency. Integration is the last such step:
 * a commit lands in the checkout, gates run against the new head, and only then
 * does the graph move to `done`. A crash between any two of those leaves work
 * that must be *finished*, never repeated — and finishing it requires the
 * operation's own book, not a guess from the repository's state.
 *
 * That book is this table. `operation_id` is the primary key, so the row is the
 * compare-and-set: the insert either creates the operation or reports that
 * somebody already did, and every later write re-states the state it was read in.
 * `landed_head_sha` and `commit_sha` are what make a retry able to skip the
 * landing it already performed, and `refusal` is what makes a settled refusal
 * replayable instead of re-decided.
 *
 * The version of the migration is **allocated**, never written here:
 * {@link createIntegrationMigration} receives the number from the single
 * allocator in the composition layer (§15.3, D08, F-63), because a literal here
 * is how two migrations end up claiming one number and the store stops opening.
 * @module
 */

import {
  GIT_LANDING_STRATEGIES,
  type AttemptId,
  type GitLandingStrategy,
  type IntegrationStrategy,
} from '@dsh-mywork/contracts'
import type { Migration, MigrationContext, SqlExecutor } from '@dsh-mywork/storage'

import { ExecutionError } from './errors.ts'

/** Journal label of the migration that creates the integration ledger. */
export const INTEGRATION_SCHEMA_NAME = 'integration-operation'

/**
 * Where one integration operation is in its lifecycle.
 *
 * The first three states are *in progress*: a retry resumes from them instead of
 * starting over. The rest are settled: a retry replays the recorded outcome and
 * touches neither the repository nor the graph.
 */
export type IntegrationState =
  /** The operation was admitted and the landing is in progress. */
  | 'landing'
  /** The approved result is committed in the target checkout; gates are owed. */
  | 'landed'
  /** Gates ran and at least one was not green; the head may be gated again. */
  | 'gated'
  /**
   * Terminal: the operation was withdrawn before any commit was made. No revert
   * is attempted; the branch is left exactly as the barrier observation found it
   * (plan 24 `:409`, T08-B).
   */
  | 'cancelled'
  /** Terminal: the graph records the task as `done`. */
  | 'done'
  /** Terminal: a human must decide; the graph records `needs-attention`. */
  | 'needs-attention'

/** Every state, in lifecycle order. */
export const INTEGRATION_STATES: readonly IntegrationState[] = Object.freeze([
  'landing',
  'landed',
  'gated',
  'cancelled',
  'done',
  'needs-attention',
])

/** States from which a retry replays the recorded outcome instead of working. */
export const INTEGRATION_TERMINAL_STATES: readonly IntegrationState[] = Object.freeze([
  'cancelled',
  'done',
  'needs-attention',
])

/**
 * Candidate states the ledger table accepts **as created** (frozen literal).
 *
 * Frozen rather than derived from {@link INTEGRATION_STATES}: a fresh database
 * must create exactly the definition earlier databases carry, and the widening
 * migration (`integration-cancelled`) replaces this text with
 * {@link INTEGRATION_CANCELLED_STATE_CHECK}. Deriving it from the contract would
 * make a fresh database skip the rebuild — and the rebuild's text match is what
 * proves the stored definition is the one the migration was written for (§3.4,
 * the `ATTEMPT_STATE_CHECK` precedent in `schema.ts:60-62`).
 */
export const INTEGRATION_STATE_CHECK = "('landing', 'landed', 'gated', 'done', 'needs-attention')"

/**
 * Candidate states after the `integration-cancelled` rebuild (frozen literal).
 *
 * The terminal `cancelled` sits after `gated`, exactly where
 * {@link INTEGRATION_STATES} lists it; keeping the frozen text beside the
 * contract is what lets the rebuild assert it recognises the definition it
 * changes.
 */
export const INTEGRATION_CANCELLED_STATE_CHECK =
  "('landing', 'landed', 'gated', 'cancelled', 'done', 'needs-attention')"

// ---------------------------------------------------------------------------
// Integration strategies the ledger records (full T09; plan 28 §D1)
// ---------------------------------------------------------------------------

/**
 * The three integration strategies that record a non-Git effect instead of a
 * Git landing (ADR028; full T09, plan 28 §D1).
 *
 * The fourth member of the contract's `INTEGRATION_STRATEGIES` — `git-merge` —
 * is deliberately absent: a `git-merge` operation records its *landing* strategy
 * (see {@link IntegrationLedgerStrategy}), because that is the value `git.land`
 * consumes when a crash retry re-enters the landing.
 */
export type NonGitIntegrationStrategy = Exclude<IntegrationStrategy, 'git-merge'>

/** Every non-Git integration strategy the ledger may record, in contract order. */
export const NON_GIT_INTEGRATION_STRATEGIES: readonly NonGitIntegrationStrategy[] = Object.freeze([
  'artifact-publish',
  'manual-receipt',
  'none',
])

/**
 * Whether a value is one of the three non-Git integration strategies.
 *
 * The dispatch predicate is deliberately stated in one place: a ledger row is a
 * non-Git operation exactly when its recorded strategy is one of these three,
 * and a Git operation exactly when it is one of `GIT_LANDING_STRATEGIES`. No
 * value belongs to both vocabularies.
 * @param value - the value to test.
 */
export function isNonGitIntegrationStrategy(value: unknown): value is NonGitIntegrationStrategy {
  return typeof value === 'string' && (NON_GIT_INTEGRATION_STRATEGIES as readonly string[]).includes(value)
}

/**
 * Whether a value is one of the two Git landing strategies the ledger records.
 * @param value - the value to test.
 */
export function isGitLandingStrategy(value: unknown): value is GitLandingStrategy {
  return typeof value === 'string' && (GIT_LANDING_STRATEGIES as readonly string[]).includes(value)
}

/**
 * The strategy vocabulary one ledger row carries (full T09, plan 28 §D1).
 *
 * A union of two closed vocabularies, not the contract's four integration
 * strategies alone. **Stated deviation D-D1 (Lead-accepted):** a `git-merge`
 * operation keeps recording the *landing* strategy it was admitted with
 * (`merge-no-ff`/`rebase`) because the recorded value is what a crash retry
 * hands back to `GitPort.land`; re-recording it as `git-merge` would change the
 * retry behaviour the accepted code path pins. The contract's fourth strategy
 * `git-merge` is therefore represented by its two landing strategies, and the
 * three genuinely new values are the non-Git ones. The two vocabularies are
 * disjoint and {@link isNonGitIntegrationStrategy} is the single dispatch
 * predicate.
 */
export type IntegrationLedgerStrategy = GitLandingStrategy | NonGitIntegrationStrategy

/**
 * The `strategy` CHECK the create migration freezes.
 *
 * Frozen as a literal rather than derived from the contract: a fresh database
 * must create exactly the definition earlier databases carry, the
 * `integration-cancelled` rebuild already replaced the *state* CHECK in place,
 * and the `integration-work-types` rebuild matches this text. Deriving it would
 * let a later contract append silently change a numbered migration's DDL.
 */
export const INTEGRATION_STRATEGY_CHECK = "('merge-no-ff', 'rebase')"

/**
 * The `strategy` CHECK after the `integration-work-types` rebuild (frozen).
 *
 * The two Git landing strategies first — byte-identical to the create
 * migration's order — then the three non-Git integration strategies in contract
 * order. A row is a Git operation exactly when it carries one of the first two.
 */
export const INTEGRATION_WORK_TYPES_STRATEGY_CHECK =
  "('merge-no-ff', 'rebase', 'artifact-publish', 'manual-receipt', 'none')"

/**
 * The exact fragments the `integration-work-types` rebuild replaces (frozen).
 *
 * The rebuild must turn the create migration's definition into the negotiated
 * one: the strategy CHECK widened and the three Git-binding columns made
 * nullable, because a non-Git operation has no base/head/diff to record. The
 * fragments are frozen text beside the DDL they belong to — a stored definition
 * that is not the one this migration was written for makes `replaceOnce` fail
 * loudly instead of being rewritten.
 */
export const INTEGRATION_GIT_BINDING_REWRITES: readonly {
  readonly from: string
  readonly to: string
}[] = Object.freeze([
  Object.freeze({
    from: `CHECK (strategy IN ${INTEGRATION_STRATEGY_CHECK})`,
    to: `CHECK (strategy IN ${INTEGRATION_WORK_TYPES_STRATEGY_CHECK})`,
  }),
  Object.freeze({ from: 'base_sha           TEXT    NOT NULL', to: 'base_sha           TEXT' }),
  Object.freeze({ from: 'approved_head_sha  TEXT    NOT NULL', to: 'approved_head_sha  TEXT' }),
  Object.freeze({ from: 'approved_diff_hash TEXT    NOT NULL', to: 'approved_diff_hash TEXT' }),
])

/** Terminal states as a SQL list, derived from the dictionary above so the two cannot drift. */
const TERMINAL_STATE_SQL = INTEGRATION_TERMINAL_STATES.map(state => `'${state}'`).join(', ')

/**
 * The ledger table.
 *
 * `gates` and `refusal` hold JSON documents: a gate result set is a list of
 * contract shapes and a refusal is a §42 error shape, and both are read back by
 * this layer alone. They are TEXT rather than nested tables because they are
 * never queried by field — the questions asked of this table are "which
 * operation" and "where did it stop", and those are columns.
 */
export const INTEGRATION_OPERATION_DDL = `
CREATE TABLE integration_operation (
  operation_id       TEXT    NOT NULL PRIMARY KEY,
  task_id            TEXT    NOT NULL,
  attempt_id         TEXT    NOT NULL,
  workspace_id       TEXT    NOT NULL,
  state              TEXT    NOT NULL CHECK (state IN ${INTEGRATION_STATE_CHECK}),
  strategy           TEXT    NOT NULL CHECK (strategy IN ${INTEGRATION_STRATEGY_CHECK}),
  base_sha           TEXT    NOT NULL,
  approved_head_sha  TEXT    NOT NULL,
  approved_diff_hash TEXT    NOT NULL,
  landed_head_sha    TEXT,
  commit_sha         TEXT,
  graph_revision     INTEGER,
  gates              TEXT,
  refusal            TEXT,
  attention_reason   TEXT,
  attention_marker   TEXT,
  decision_marker    TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
) STRICT
`

/** The index an operator reads: the open operations of one task. */
export const INTEGRATION_OPERATION_INDEX_DDL =
  'CREATE INDEX integration_operation_task ON integration_operation (task_id, state)'

/**
 * The migration that creates the integration ledger.
 *
 * The number comes from the version allocator (F-63) at the composition root;
 * passing it in is what keeps a literal out of this file (D08, R-04).
 * @param version - the allocated version this migration brings the database to.
 * @throws {ExecutionError} `invalid-input` for a version that is not a positive integer.
 */
export function createIntegrationMigration(version: number): Migration {
  if (!Number.isInteger(version) || version < 1) {
    throw new ExecutionError(
      'invalid-input',
      `dsh-mywork: a migration version must be a positive integer allocated by the version allocator, received ${String(version)}`,
      { details: { version: Number.isFinite(version) ? version : null } },
    )
  }
  return {
    version,
    name: INTEGRATION_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(INTEGRATION_OPERATION_DDL)
      context.exec(INTEGRATION_OPERATION_INDEX_DDL)
    },
  }
}

/** One `integration_operation` row as this layer reads and writes it. */
export interface IntegrationOperationRecord {
  /** Operation identity; the idempotency key of the whole integration. */
  readonly operationId: string
  /** Task the approved attempt belongs to. */
  readonly taskId: string
  /** Attempt whose result was approved. */
  readonly attemptId: AttemptId
  /** Workspace the task belongs to. */
  readonly workspaceId: string
  /** Where the operation is in its lifecycle. */
  readonly state: IntegrationState
  /**
   * How the operation's approved result reaches the workspace.
   *
   * A Git landing strategy (`merge-no-ff`/`rebase`) for a `git-merge` operation;
   * one of the three non-Git integration strategies for the other paths. See
   * {@link IntegrationLedgerStrategy} for why the union is not the contract's
   * four strategy names.
   */
  readonly strategy: IntegrationLedgerStrategy
  /** Revision the attempt started from; `null` for a non-Git operation (nothing lands). */
  readonly baseSha: string | null
  /** Head SHA the approval was bound to; `null` for a non-Git operation. */
  readonly approvedHeadSha: string | null
  /** Diff hash the approval was bound to; `null` for a non-Git operation. */
  readonly approvedDiffHash: string | null
  /** Head after the integrator's commit; `null` before the landing. */
  readonly landedHeadSha: string | null
  /** Commit the integrator created, carrying the `Refs: mw-<hash>` trailer. */
  readonly commitSha: string | null
  /** Graph revision the final transition observed; `null` until `done`. */
  readonly graphRevision: number | null
  /** Serialised gate results of the last gate run; `null` before one ran. */
  readonly gates: string | null
  /** Serialised §42 error shape of the last refusal; `null` when none was recorded. */
  readonly refusal: string | null
  /** `needs-attention` reason of a settled escalation; `null` when none was raised. */
  readonly attentionReason: string | null
  /** Marker the board carrier returned for the attention record. */
  readonly attentionMarker: string | null
  /** Marker of the requested human decision (`D14`/`MW-030` owns the entity). */
  readonly decisionMarker: string | null
  /** Clock reading of the insert. */
  readonly createdAt: number
  /** Clock reading of the last write. */
  readonly updatedAt: number
}

/**
 * A ledger row whose Git binding is present: the shape the Git path may drive.
 *
 * The columns are nullable in the table because a non-Git operation records no
 * base, head, or diff. The Git path cannot work with a row that lost them, so it
 * narrows through {@link gitBoundIntegrationOperation} instead of asserting the
 * values: a row whose recorded strategy is a Git landing strategy but whose
 * binding is absent is a corrupt row, and the integrator refuses it as a
 * conflict rather than reading `null` as a SHA.
 */
export type GitBoundIntegrationOperationRecord = IntegrationOperationRecord & {
  readonly strategy: GitLandingStrategy
  readonly baseSha: string
  readonly approvedHeadSha: string
  readonly approvedDiffHash: string
}

/**
 * Narrow a ledger row to {@link GitBoundIntegrationOperationRecord}.
 * @param record - the row to narrow; `undefined` passes through.
 * @returns the row when it carries a Git landing strategy and all three binding
 *   columns, otherwise `undefined`.
 */
export function gitBoundIntegrationOperation(
  record: IntegrationOperationRecord | undefined,
): GitBoundIntegrationOperationRecord | undefined {
  if (record === undefined) return undefined
  if (!isGitLandingStrategy(record.strategy)) return undefined
  if (record.baseSha === null || record.approvedHeadSha === null || record.approvedDiffHash === null) {
    return undefined
  }
  return record as GitBoundIntegrationOperationRecord
}

/** Fields a caller may change after the row exists; the rest are immutable identity. */
export interface IntegrationOperationPatch {
  /** Next state. */
  readonly state?: IntegrationState
  /** Head after the integrator's commit. */
  readonly landedHeadSha?: string
  /** Commit the integrator created. */
  readonly commitSha?: string
  /** Graph revision the final transition observed. */
  readonly graphRevision?: number
  /** Serialised gate results of the last run. */
  readonly gates?: string
  /** Serialised refusal to record. */
  readonly refusal?: string
  /** Reason of a settled escalation. */
  readonly attentionReason?: string
  /** Marker of the attention record. */
  readonly attentionMarker?: string
  /** Marker of the requested human decision. */
  readonly decisionMarker?: string
}

/** One row as SQLite returns it. */
interface IntegrationRow {
  readonly operation_id: string
  readonly task_id: string
  readonly attempt_id: string
  readonly workspace_id: string
  readonly state: string
  readonly strategy: string
  readonly base_sha: string | null
  readonly approved_head_sha: string | null
  readonly approved_diff_hash: string | null
  readonly landed_head_sha: string | null
  readonly commit_sha: string | null
  readonly graph_revision: number | null
  readonly gates: string | null
  readonly refusal: string | null
  readonly attention_reason: string | null
  readonly attention_marker: string | null
  readonly decision_marker: string | null
  readonly created_at: number
  readonly updated_at: number
}

/** Read one row into the frozen record shape. */
function toRecord(row: IntegrationRow): IntegrationOperationRecord {
  return Object.freeze({
    operationId: String(row.operation_id),
    taskId: String(row.task_id),
    attemptId: String(row.attempt_id),
    workspaceId: String(row.workspace_id),
    state: String(row.state) as IntegrationState,
    strategy: String(row.strategy) as IntegrationLedgerStrategy,
    baseSha: row.base_sha === null ? null : String(row.base_sha),
    approvedHeadSha: row.approved_head_sha === null ? null : String(row.approved_head_sha),
    approvedDiffHash: row.approved_diff_hash === null ? null : String(row.approved_diff_hash),
    landedHeadSha: row.landed_head_sha === null ? null : String(row.landed_head_sha),
    commitSha: row.commit_sha === null ? null : String(row.commit_sha),
    graphRevision: row.graph_revision === null ? null : Number(row.graph_revision),
    gates: row.gates === null ? null : String(row.gates),
    refusal: row.refusal === null ? null : String(row.refusal),
    attentionReason: row.attention_reason === null ? null : String(row.attention_reason),
    attentionMarker: row.attention_marker === null ? null : String(row.attention_marker),
    decisionMarker: row.decision_marker === null ? null : String(row.decision_marker),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  })
}

/**
 * Claim one integration operation.
 *
 * The insert is the compare-and-set: `ON CONFLICT DO NOTHING` makes the second
 * caller of one `operationId` observe zero changed rows instead of a duplicate,
 * so a retry can be told "this operation exists" without a read-then-write race.
 * @param executor - transaction to write through.
 * @param record - the operation's identity and its first state.
 * @returns true when this caller created the row, false when it already existed.
 */
export function insertIntegrationOperation(executor: SqlExecutor, record: IntegrationOperationRecord): boolean {
  const changed = executor.run(
    `INSERT INTO integration_operation (
       operation_id, task_id, attempt_id, workspace_id, state, strategy,
       base_sha, approved_head_sha, approved_diff_hash,
       landed_head_sha, commit_sha, graph_revision, gates, refusal,
       attention_reason, attention_marker, decision_marker, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (operation_id) DO NOTHING`,
    record.operationId,
    record.taskId,
    record.attemptId,
    record.workspaceId,
    record.state,
    record.strategy,
    record.baseSha,
    record.approvedHeadSha,
    record.approvedDiffHash,
    record.landedHeadSha,
    record.commitSha,
    record.graphRevision,
    record.gates,
    record.refusal,
    record.attentionReason,
    record.attentionMarker,
    record.decisionMarker,
    record.createdAt,
    record.updatedAt,
  )
  return changed === 1
}

/**
 * Read one integration operation.
 * @param executor - transaction to read through.
 * @param operationId - operation identity.
 * @returns the record, or `undefined` when the operation was never admitted.
 */
export function readIntegrationOperation(
  executor: SqlExecutor,
  operationId: string,
): IntegrationOperationRecord | undefined {
  const row = executor.get('SELECT * FROM integration_operation WHERE operation_id = ?', operationId)
  return row === undefined ? undefined : toRecord(row as unknown as IntegrationRow)
}

/**
 * List the integration operations that still owe work.
 *
 * A settled operation — `done` or `needs-attention` — is finished for a retry and
 * is not listed: the caller this exists for resumes the ones that can still move.
 * `created_at` order makes the pass deterministic (and lets an older wait be
 * answered first); the operation id breaks a tie so two rows created in the same
 * millisecond still come back in one stable order.
 * @param executor - transaction to read through.
 * @returns the open operations, oldest first.
 */
export function listOpenIntegrationOperations(executor: SqlExecutor): readonly IntegrationOperationRecord[] {
  const rows = executor.all(
    `SELECT * FROM integration_operation
      WHERE state NOT IN (${TERMINAL_STATE_SQL})
      ORDER BY created_at, operation_id`,
  )
  return Object.freeze(rows.map(row => toRecord(row as unknown as IntegrationRow)))
}

/**
 * Read the latest operation of each given task in **one statement** (T10).
 *
 * The batched form of the ledger's per-task read, for a board that answers for up
 * to 200 cards per snapshot: one `task_id IN (…)` statement over the existing
 * `integration_operation` table and its task index, then the newest row per task
 * in memory (`updated_at`, then `operation_id`, matching the single-task read).
 * A task with no operation simply has no entry. The caller bounds the id list;
 * ids are bound parameters, never interpolated into SQL.
 * @param executor - transaction or read surface to read through.
 * @param taskIds - tasks whose latest operation is wanted.
 * @returns each task id mapped to its latest operation, when it has one.
 */
export function latestIntegrationOperationsForTasks(
  executor: SqlExecutor,
  taskIds: readonly string[],
): ReadonlyMap<string, IntegrationOperationRecord> {
  const ids = [...new Set(taskIds)]
  const latest = new Map<string, IntegrationOperationRecord>()
  if (ids.length === 0) return latest
  const placeholders = ids.map(() => '?').join(', ')
  const rows = executor.all(
    `SELECT * FROM integration_operation WHERE task_id IN (${placeholders})
      ORDER BY task_id, updated_at DESC, operation_id DESC`,
    ...ids,
  )
  for (const row of rows) {
    const record = toRecord(row as unknown as IntegrationRow)
    if (!latest.has(record.taskId)) latest.set(record.taskId, record)
  }
  return latest
}

/**
 * Advance one integration operation, guarded by the state it was read in.
 *
 * The `WHERE` clause re-states the observed state, so two callers that read the
 * same row cannot both apply a patch: the loser observes zero changed rows and
 * must re-read instead of overwriting the winner's decision.
 * @param executor - transaction to write through.
 * @param operationId - operation identity.
 * @param from - state the caller observed.
 * @param patch - fields to change, plus the clock reading of the write.
 * @returns true when this caller's patch was the one applied.
 */
export function advanceIntegrationOperation(
  executor: SqlExecutor,
  operationId: string,
  from: IntegrationState,
  patch: IntegrationOperationPatch & { readonly at: number },
): boolean {
  const changed = executor.run(
    `UPDATE integration_operation
        SET state            = COALESCE(?, state),
            landed_head_sha  = COALESCE(?, landed_head_sha),
            commit_sha       = COALESCE(?, commit_sha),
            graph_revision   = COALESCE(?, graph_revision),
            gates            = COALESCE(?, gates),
            refusal          = COALESCE(?, refusal),
            attention_reason = COALESCE(?, attention_reason),
            attention_marker = COALESCE(?, attention_marker),
            decision_marker  = COALESCE(?, decision_marker),
            updated_at       = ?
      WHERE operation_id = ? AND state = ?`,
    patch.state ?? null,
    patch.landedHeadSha ?? null,
    patch.commitSha ?? null,
    patch.graphRevision ?? null,
    patch.gates ?? null,
    patch.refusal ?? null,
    patch.attentionReason ?? null,
    patch.attentionMarker ?? null,
    patch.decisionMarker ?? null,
    patch.at,
    operationId,
    from,
  )
  return changed === 1
}

/** Whether a state settles the operation, so a retry must replay instead of work. */
export function isIntegrationTerminal(state: IntegrationState): boolean {
  return INTEGRATION_TERMINAL_STATES.includes(state)
}
