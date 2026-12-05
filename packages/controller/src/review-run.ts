/**
 * The autonomous reviewer (T05-D1): a queued review is claimed by the
 * independent identity the scheduler chose, examined by a model session of its
 * own, and ruled through the existing review path.
 *
 * Until this module the queue had no consumer: the scheduler admitted review
 * work and the admission sink dropped it as unrouted, so a review left `queued`
 * only when a deployment called `reviewPath.rule` by hand. The pieces it uses
 * all existed — `ReviewQueue.claimReview`, `ReviewQueue.scopeOf`, the attempt
 * run port, `ReviewLaunch.rule` — and this module only orders them.
 *
 * Six facts about the shape are deliberate:
 *
 * - **One durable run per review.** {@link REVIEW_RUN_TABLE} holds one row per
 *   review, written before the claim. A second admission of the same review
 *   finds the row and starts nothing, in this process and after a restart.
 * - **The verdict is structured and bound to its session.** The model states it
 *   by calling {@link REVIEW_VERDICT_TOOL}; the tool accepts a call only from the
 *   session the run started, while the run is under way, and only once. Nothing
 *   the model writes anywhere else is read as a verdict.
 * - **The ruling is the runner's.** The runner, not the model, calls
 *   `ReviewLaunch.rule` with the reviewer's grant and the attempt's checkout.
 *   Gate results are judged before a review exists (`requestReview`), so a model
 *   that claims its tests pass changes nothing.
 * - **No verdict is not a verdict.** A known terminal run without one settles as
 *   `failed`; an unknown, refused or interrupted bound run stays adoptable in the
 *   same session. A recorded verdict wins even if the transport later fails.
 *   From T05-D2b on, a terminal
 *   failure of a review the run claimed is not the end of the story: the escalation
 *   sweep turns it into durable `needs-attention` evidence (`review-failed`), and the
 *   reviewer's own structured `escalate` verdict becomes a human decision
 *   (`review-escalated`) through `ReviewLaunch.rule` and the escalation carrier. A
 *   retryable failure that never bound a session is reopened as before, never
 *   escalated.
 * - **The sweep is bounded, acknowledged, and fair.** A completed escalation is
 *   durably acknowledged in the book (`escalated_at`), so a bounded window of
 *   terminal failures always advances to the rows behind it; a failed attempt is
 *   stamped (`escalation_attempted_at`) and rotates behind the untouched rows, so a
 *   permanently stuck escalation cannot starve the others. Both stamps arrive by
 *   their own allocated migration (no rebuild of the STRICT book) and a lost stamp is
 *   harmless: the escalation replay is idempotent (content-addressed attention,
 *   deterministic decision).
 * - **No transaction spans I/O.** The book writes its row in short
 *   transactions; the claim, the session, the evidence reads, and the ruling run
 *   between them.
 * @module
 */

import {
  HUMAN_GATES,
  isAttemptRunStateUnknown,
  isAttemptRunYielded,
  type ArtifactRef,
  type AttemptId,
  type BudgetLimits,
  type AttemptRunAnswer,
  type AttemptRunPort,
  type ClockPort,
  type ControllerEpoch,
  type EpochMs,
  type HumanGate,
  type OperationMeta,
  type Permission,
  type Result,
  type ReviewId,
  type SchedulerAdmission,
  type SessionId,
  type TaskId,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import { defineOperationMeta, fail, MyWorkError, requiresWorktree, systemClock } from '@dsh-mywork/core'
import {
  readAttempt,
  readAttemptWorktree,
  type ReviewActor,
  type ReviewClaim,
  type ReviewEscalationOutcome,
  type ReviewProgress,
  type ReviewQueue,
} from '@dsh-mywork/execution'
import type { Migration, MigrationContext, MyWorkStore, SqlRow } from '@dsh-mywork/storage'

import type { AttemptRunSessionBook } from './attempt-run.ts'
import type { ReviewEscalationFacts, ReviewEscalationPort } from './review-escalation.ts'
import type { ReviewLaunch, ReviewLaunchRecord } from './review-launch.ts'

/** Journal name of the migration that creates the review-run book. */
export const REVIEW_RUN_SCHEMA_NAME = 'review-run'

/** Key the composition root requests the version under. */
export const REVIEW_RUN_ALLOCATION_KEY = 'review-run'

/** One row per review the runner took on. */
export const REVIEW_RUN_TABLE = 'review_run'

/** Prefix of a review run's identifier; it never collides with an attempt run's. */
export const REVIEW_RUN_ID_PREFIX = 'review-run:'

/** Name of the host tool a reviewer states its verdict with. */
export const REVIEW_VERDICT_TOOL = 'mywork_review_verdict'

/** Correlation id of every operation the runner performs. */
export const REVIEW_RUN_CORRELATION_ID = 'review-run'

/** Longest summary a verdict may carry. */
export const REVIEW_VERDICT_SUMMARY_MAX = 2_000

/** Most findings a verdict may carry. */
export const REVIEW_VERDICT_FINDINGS_MAX = 50

/** Longest single finding. */
export const REVIEW_VERDICT_FINDING_MAX = 1_000

/** Largest single evidence artifact rendered into the reviewer's prompt. */
export const REVIEW_EVIDENCE_ARTIFACT_MAX_BYTES = 64 * 1024

/** Largest evidence a reviewer's prompt carries in total. */
export const REVIEW_EVIDENCE_TOTAL_MAX_BYTES = 256 * 1024

/** States of one review run. */
export type ReviewRunState = 'starting' | 'running' | 'verdict' | 'ruled' | 'failed'

/**
 * Codes a run that never bound its session may be started again after: the
 * cause can pass, and such a run never prompted the model. A ruling refused with
 * one of them keeps its verdict for a later pass instead of failing.
 */
export const REVIEW_RUN_RETRYABLE_CODES = Object.freeze([
  'ADAPTER_UNAVAILABLE',
  'NOT_LEADER',
  'STALE_REVISION',
  'RUN_INTERRUPTED',
  'FAILED',
] as const)

const RETRYABLE_SQL = REVIEW_RUN_RETRYABLE_CODES.map(code => `'${code}'`).join(', ')

/** The harness policy every reviewer session runs under (`REVIEW_HARNESS_POLICY`, §31). */
const REVIEW_PERMISSION = 'read-only'

/** States in which the reviewer's session may still ask the model. */
export const REVIEW_RUN_LIVE_STATES: readonly ReviewRunState[] = Object.freeze(['starting', 'running'])

/**
 * The review-run DDL, frozen as text: a later change arrives by its own migration.
 *
 * `session_id` is unique so one session can never state the verdict of two
 * reviews; `verdict` is the validated verdict as JSON, written once.
 */
const REVIEW_RUN_DDL = `
CREATE TABLE ${REVIEW_RUN_TABLE} (
  review_id    TEXT    NOT NULL PRIMARY KEY,
  run_id       TEXT    NOT NULL UNIQUE,
  task_id      TEXT    NOT NULL,
  attempt_id   TEXT    NOT NULL,
  workspace_id TEXT    NOT NULL,
  reviewer_id  TEXT    NOT NULL,
  blueprint_id TEXT    NOT NULL,
  preset       TEXT    NOT NULL,
  session_id   TEXT    UNIQUE,
  state        TEXT    NOT NULL CHECK (state IN ('starting', 'running', 'verdict', 'ruled', 'failed')),
  verdict      TEXT,
  code         TEXT,
  reason       TEXT,
  started_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX ${REVIEW_RUN_TABLE}_state ON ${REVIEW_RUN_TABLE} (state);
`

/**
 * Build the review-run migration for the version the allocator handed out.
 * @param version - the allocated version.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createReviewRunMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(`dsh-mywork: the review-run migration needs a positive allocated version, received ${String(version)}`)
  }
  return Object.freeze({
    version,
    name: REVIEW_RUN_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(REVIEW_RUN_DDL)
    },
  })
}

/** Journal name of the migration that adds the escalation acknowledgement to the book. */
export const REVIEW_RUN_ESCALATION_SCHEMA_NAME = 'review-run-escalation'

/** Key the composition root requests the escalation-acknowledgement version under. */
export const REVIEW_RUN_ESCALATION_ALLOCATION_KEY = 'review-run-escalation'

/**
 * The escalation-acknowledgement columns, added to the frozen book in place.
 *
 * `escalated_at` is the durable acknowledgement (T05-D2b review fix P1): a terminal
 * failure whose escalation was completed is never swept again, so a bounded sweep
 * cannot starve the rows behind it. `escalation_attempted_at` is the fair-rotation
 * stamp: a row whose queue or carrier step failed is moved behind the untouched
 * rows, so one stuck escalation cannot occupy the bounded window on every pass.
 * Both are nullable because a fresh run and a run under way have neither, and the
 * table is STRICT+CHECK-bound, so `ALTER TABLE … ADD COLUMN` adds them without a
 * rebuild — the migration is one DDL statement per column, not a table copy.
 */
const REVIEW_RUN_ESCALATION_DDL = `
ALTER TABLE ${REVIEW_RUN_TABLE} ADD COLUMN escalated_at INTEGER;
ALTER TABLE ${REVIEW_RUN_TABLE} ADD COLUMN escalation_attempted_at INTEGER;
`

/**
 * Build the escalation-acknowledgement migration for the allocated version.
 *
 * It is a separate migration rather than an edit of {@link createReviewRunMigration}
 * because the book migration is frozen: a database this build already numbered keeps
 * its versions, and the ALTER arrives on open under its own number (§15.3, F-63).
 * @param version - the allocated version.
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createReviewRunEscalationMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the review-run escalation migration needs a positive allocated version, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: REVIEW_RUN_ESCALATION_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(REVIEW_RUN_ESCALATION_DDL)
    },
  })
}

/** The run identifier of one review. */
export function reviewRunId(reviewId: ReviewId | string): string {
  return `${REVIEW_RUN_ID_PREFIX}${reviewId}`
}

/** A verdict as the reviewer stated it, after validation. */
export interface ReviewRunVerdict {
  readonly verdict: 'approve' | 'reject' | 'escalate'
  readonly summary: string
  readonly findings: readonly string[]
  /** §28 gate a human decides; present exactly on `escalate`. */
  readonly gate?: HumanGate
}

/** A validation answer: the verdict, or why it is not one. */
export type ReviewVerdictParse =
  | { readonly ok: true; readonly verdict: ReviewRunVerdict }
  | { readonly ok: false; readonly reason: string }

const VERDICT_KEYS = Object.freeze(['verdict', 'summary', 'findings', 'gate'])

/**
 * Validate a verdict exactly: a closed shape, bounded text, a gate only on
 * `escalate` and always there.
 * @param value - the tool arguments, or a stored verdict.
 */
export function parseReviewVerdict(value: unknown): ReviewVerdictParse {
  const no = (reason: string): ReviewVerdictParse => Object.freeze({ ok: false, reason })
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return no('the verdict is not an object')
  const record = value as Record<string, unknown>
  const extra = Object.keys(record).filter(key => !VERDICT_KEYS.includes(key))
  if (extra.length > 0) return no(`the verdict has unknown fields: ${extra.join(', ')}`)
  const verdict = record['verdict']
  if (verdict !== 'approve' && verdict !== 'reject' && verdict !== 'escalate') {
    return no('"verdict" must be "approve", "reject", or "escalate"')
  }
  const summary = typeof record['summary'] === 'string' ? record['summary'].trim() : ''
  if (summary === '' || summary.length > REVIEW_VERDICT_SUMMARY_MAX) {
    return no(`"summary" must be 1 to ${REVIEW_VERDICT_SUMMARY_MAX} characters`)
  }
  const findings = record['findings'] ?? []
  if (!Array.isArray(findings) || findings.length > REVIEW_VERDICT_FINDINGS_MAX) {
    return no(`"findings" must be a list of at most ${REVIEW_VERDICT_FINDINGS_MAX} lines`)
  }
  const lines: string[] = []
  for (const finding of findings) {
    const line = typeof finding === 'string' ? finding.trim() : ''
    if (line === '' || line.length > REVIEW_VERDICT_FINDING_MAX) {
      return no(`every finding must be 1 to ${REVIEW_VERDICT_FINDING_MAX} characters`)
    }
    lines.push(line)
  }
  const gate = record['gate']
  if (verdict === 'escalate') {
    if (typeof gate !== 'string' || !(HUMAN_GATES as readonly string[]).includes(gate)) {
      return no(`"escalate" needs "gate", one of: ${HUMAN_GATES.join(', ')}`)
    }
  } else if (gate !== undefined) {
    return no('"gate" belongs to "escalate" only')
  }
  return Object.freeze({
    ok: true,
    verdict: Object.freeze({
      verdict,
      summary,
      findings: Object.freeze(lines),
      ...(verdict === 'escalate' ? { gate: gate as HumanGate } : {}),
    }),
  })
}

/** One row of the book. */
export interface ReviewRunRow {
  readonly reviewId: ReviewId
  readonly runId: string
  readonly taskId: TaskId
  readonly attemptId: AttemptId
  readonly workspaceId: WorkspaceId
  readonly reviewerId: string
  readonly blueprintId: string
  readonly preset: string
  readonly sessionId?: SessionId
  readonly state: ReviewRunState
  readonly verdict?: ReviewRunVerdict
  readonly code?: string
  readonly reason?: string
  readonly startedAt: EpochMs
  readonly updatedAt: EpochMs
}

/** What the book is asked to open a run with. */
export interface ReviewRunStart {
  readonly reviewId: ReviewId
  readonly taskId: TaskId
  readonly attemptId: AttemptId
  readonly workspaceId: WorkspaceId
  readonly reviewerId: string
  readonly blueprintId: string
  readonly preset: string
}

/** The durable book of review runs. */
export interface ReviewRunBook {
  /**
   * Open the run of a review. `exists` when the review already has one, except a
   * run that failed before binding a session on a cause that can pass: that one
   * is `reopened` for the reviewer now admitted, since no model work was spent.
   */
  begin(start: ReviewRunStart): 'started' | 'reopened' | 'exists'
  /**
   * Put a run that never bound a session back to `starting`, for a restart.
   * @returns false when the run moved on, or is not such a run.
   */
  reopen(reviewId: ReviewId): boolean
  /**
   * Bind the started session to its run, before its prompt is admitted.
   * @throws {Error} when the run is not `starting` or holds another session.
   */
  bind(reviewId: ReviewId, sessionId: SessionId): void
  /** Record the verdict a session stated; the first valid one wins. */
  record(sessionId: SessionId, value: unknown): ReviewVerdictParse & { readonly reviewId?: ReviewId }
  /** One run. */
  read(reviewId: ReviewId): ReviewRunRow | undefined
  /**
   * Settle a run as ruled or failed; a settled run is not moved again. With
   * `expected`, only a run still in that state is settled.
   * @returns whether the run was settled.
   */
  settle(reviewId: ReviewId, state: 'ruled' | 'failed', code: string | undefined, reason: string, expected?: ReviewRunState): boolean
  /** Runs a restart must finish: `starting`, `running`, and `verdict`. */
  pending(): readonly ReviewRunRow[]
  /** Runs that failed before binding a session, on a cause that can pass. */
  retryable(): readonly ReviewRunRow[]
  /**
   * Terminal failures whose escalation is still owed (T05-D2b), longest-waiting first.
   *
   * Exactly the rows {@link retryable} does not answer: `failed`, and either bound to
   * a session or failed on a code that cannot pass, **and** not yet durably
   * acknowledged by the escalation sweep. A retryable unbound failure is reopened by
   * the existing pass and never escalated; everything else is a review a human has to
   * resolve, until the sweep has completed its escalation or retired it.
   *
   * The order is the fair rotation of the bounded sweep: a row whose last attempt
   * failed (`escalation_attempted_at`) moves behind the rows never attempted, so a
   * permanently stuck escalation cannot monopolise the window, and among equally
   * attempted rows the oldest change goes first. Bounded by `limit`, so one pass
   * cannot walk an arbitrarily large history; the acknowledgement is what makes the
   * next pass reach the rows behind it.
   * @param limit - most rows to answer; must be a positive safe integer.
   */
  failedPendingEscalation(limit: number): readonly ReviewRunRow[]
  /**
   * Durably acknowledge that the failed run's escalation is handled (T05-D2b fix P1):
   * the row leaves {@link failedPendingEscalation} for good.
   *
   * A compare-and-set on `state='failed' AND escalated_at IS NULL`: the first pass
   * that completes the escalation wins, a replay is a no-op. The sweep calls it only
   * after the whole escalation succeeded (queue move **and** carrier), or when the
   * row's review line is terminal and nothing will ever be escalated; a failure to
   * write it is harmless — the next pass replays the idempotent escalation.
   * @param reviewId - the failed run.
   * @param at - clock reading of the acknowledgement.
   * @returns whether this call acknowledged the row.
   */
  markEscalated(reviewId: ReviewId, at: EpochMs): boolean
  /**
   * Record an escalation attempt that did not complete (T05-D2b fix P1).
   *
   * Rotates the row behind the ones not attempted yet (see
   * {@link failedPendingEscalation}) and leaves it pending, so the next sweep retries
   * it instead of spending the bounded window on it first on every pass.
   * @param reviewId - the failed run.
   * @param at - clock reading of the attempt.
   * @returns whether a pending row was stamped.
   */
  markEscalationAttempt(reviewId: ReviewId, at: EpochMs): boolean
}

function rowOf(row: SqlRow): ReviewRunRow {
  const text = (key: string): string | undefined => (typeof row[key] === 'string' ? row[key] : undefined)
  const stored = text('verdict')
  const code = text('code')
  const reason = text('reason')
  const sessionId = text('session_id')
  let verdict: ReviewRunVerdict | undefined
  if (stored !== undefined) {
    try {
      const parsed = parseReviewVerdict(JSON.parse(stored))
      verdict = parsed.ok ? parsed.verdict : undefined
    } catch {
      verdict = undefined
    }
  }
  return Object.freeze({
    reviewId: String(row['review_id']) as ReviewId,
    runId: String(row['run_id']),
    taskId: String(row['task_id']) as TaskId,
    attemptId: String(row['attempt_id']) as AttemptId,
    workspaceId: String(row['workspace_id']) as WorkspaceId,
    reviewerId: String(row['reviewer_id']),
    blueprintId: String(row['blueprint_id']),
    preset: String(row['preset']),
    ...(sessionId === undefined ? {} : { sessionId: sessionId as SessionId }),
    state: String(row['state']) as ReviewRunState,
    ...(verdict === undefined ? {} : { verdict }),
    ...(code === undefined ? {} : { code }),
    ...(reason === undefined ? {} : { reason }),
    startedAt: Number(row['started_at']) as EpochMs,
    updatedAt: Number(row['updated_at']) as EpochMs,
  })
}

const ROW_COLUMNS = 'review_id, run_id, task_id, attempt_id, workspace_id, reviewer_id, blueprint_id, preset, session_id, state, verdict, code, reason, started_at, updated_at'

/**
 * Build the book over the controller store, resolved per call.
 * @param store - the open controller store, or nothing while this controller does not lead.
 * @param clock - time source of the rows.
 */
export function createReviewRunBook(store: () => MyWorkStore | undefined, clock: ClockPort = systemClock): ReviewRunBook {
  function open(): MyWorkStore {
    const opened = store()
    if (opened === undefined) throw new Error('dsh-mywork: the review-run book is not open')
    return opened
  }
  return Object.freeze({
    begin(start: ReviewRunStart): 'started' | 'reopened' | 'exists' {
      const now = clock.now()
      return open().transaction(tx => {
        if (tx.get(`SELECT review_id FROM ${REVIEW_RUN_TABLE} WHERE review_id = ?`, start.reviewId) !== undefined) {
          const reopened = tx.run(
            `UPDATE ${REVIEW_RUN_TABLE} SET reviewer_id = ?, blueprint_id = ?, preset = ?, state = 'starting', verdict = NULL,`
              + ` code = NULL, reason = NULL, updated_at = ? WHERE review_id = ? AND state = 'failed' AND session_id IS NULL`
              + ` AND code IN (${RETRYABLE_SQL})`,
            start.reviewerId, start.blueprintId, start.preset, now, start.reviewId,
          )
          return reopened > 0 ? 'reopened' : 'exists'
        }
        tx.run(
          `INSERT INTO ${REVIEW_RUN_TABLE} (review_id, run_id, task_id, attempt_id, workspace_id, reviewer_id, blueprint_id, preset,`
            + " state, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?)",
          start.reviewId, reviewRunId(start.reviewId), start.taskId, start.attemptId, start.workspaceId, start.reviewerId,
          start.blueprintId, start.preset, now, now,
        )
        return 'started'
      })
    },

    reopen(reviewId: ReviewId): boolean {
      return open().transaction(tx => tx.run(
        `UPDATE ${REVIEW_RUN_TABLE} SET state = 'starting', verdict = NULL, code = NULL, reason = NULL, updated_at = ?`
          + ` WHERE review_id = ? AND session_id IS NULL AND (state = 'starting' OR (state = 'failed' AND code IN (${RETRYABLE_SQL})))`,
        clock.now(), reviewId,
      ) > 0)
    },

    bind(reviewId: ReviewId, sessionId: SessionId): void {
      if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('dsh-mywork: a review run is bound to a session id')
      open().transaction(tx => {
        const row = tx.get(`SELECT state, session_id FROM ${REVIEW_RUN_TABLE} WHERE review_id = ?`, reviewId)
        if (row === undefined) throw new Error(`dsh-mywork: review "${reviewId}" has no run to bind a session to`)
        if (row['session_id'] === sessionId) return
        if (row['state'] !== 'starting' || row['session_id'] !== null) {
          throw new Error(`dsh-mywork: the run of review "${reviewId}" is "${String(row['state'])}" and cannot take session "${sessionId}"`)
        }
        tx.run(
          `UPDATE ${REVIEW_RUN_TABLE} SET session_id = ?, state = 'running', updated_at = ? WHERE review_id = ?`,
          sessionId, clock.now(), reviewId,
        )
      })
    },

    record(sessionId: SessionId, value: unknown): ReviewVerdictParse & { readonly reviewId?: ReviewId } {
      const parsed = parseReviewVerdict(value)
      if (!parsed.ok) return parsed
      if (typeof sessionId !== 'string' || sessionId === '') {
        return Object.freeze({ ok: false, reason: 'the call comes from no agent session' })
      }
      return open().transaction(tx => {
        const row = tx.get(`SELECT review_id, state FROM ${REVIEW_RUN_TABLE} WHERE session_id = ?`, sessionId)
        if (row === undefined) {
          return Object.freeze({ ok: false as const, reason: 'this session does not run a MyWork review' })
        }
        const reviewId = String(row['review_id']) as ReviewId
        if (row['state'] !== 'running') {
          return Object.freeze({ ok: false as const, reviewId, reason: `the review run is "${String(row['state'])}" and takes no verdict` })
        }
        tx.run(
          `UPDATE ${REVIEW_RUN_TABLE} SET verdict = ?, state = 'verdict', updated_at = ? WHERE review_id = ? AND state = 'running'`,
          JSON.stringify(parsed.verdict), clock.now(), reviewId,
        )
        return Object.freeze({ ok: true as const, verdict: parsed.verdict, reviewId })
      })
    },

    read(reviewId: ReviewId): ReviewRunRow | undefined {
      const row = open().read(reader => reader.get(`SELECT ${ROW_COLUMNS} FROM ${REVIEW_RUN_TABLE} WHERE review_id = ?`, reviewId))
      return row === undefined ? undefined : rowOf(row)
    },

    settle(reviewId: ReviewId, state: 'ruled' | 'failed', code: string | undefined, reason: string, expected?: ReviewRunState): boolean {
      return open().transaction(tx => tx.run(
        `UPDATE ${REVIEW_RUN_TABLE} SET state = ?, code = ?, reason = ?, updated_at = ?`
          + " WHERE review_id = ? AND state IN ('starting', 'running', 'verdict')"
          + (expected === undefined ? '' : ' AND state = ?'),
        state, code ?? null, reason.slice(0, 2_000), clock.now(), reviewId, ...(expected === undefined ? [] : [expected]),
      ) > 0)
    },

    pending(): readonly ReviewRunRow[] {
      const rows = open().read(reader => reader.all(
        `SELECT ${ROW_COLUMNS} FROM ${REVIEW_RUN_TABLE} WHERE state IN ('starting', 'running', 'verdict') ORDER BY started_at`,
      ))
      return Object.freeze(rows.map(rowOf))
    },

    retryable(): readonly ReviewRunRow[] {
      const rows = open().read(reader => reader.all(
        `SELECT ${ROW_COLUMNS} FROM ${REVIEW_RUN_TABLE} WHERE state = 'failed' AND session_id IS NULL`
          + ` AND code IN (${RETRYABLE_SQL}) ORDER BY started_at`,
      ))
      return Object.freeze(rows.map(rowOf))
    },

    failedPendingEscalation(limit: number): readonly ReviewRunRow[] {
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new TypeError(`dsh-mywork: the escalation sweep needs a positive row limit, received ${String(limit)}`)
      }
      // `NOT (session_id IS NULL AND code IN (retryable))` written as its NULL-safe
      // equivalent: a failed row with no code is terminal too, and SQL's three-valued
      // logic would silently exempt it from the negation. `escalated_at IS NULL` is
      // the durable acknowledgement: a completed escalation leaves this list, so the
      // bounded window always advances to the rows behind it.
      const rows = open().read(reader => reader.all(
        `SELECT ${ROW_COLUMNS} FROM ${REVIEW_RUN_TABLE} WHERE state = 'failed' AND escalated_at IS NULL`
          + ` AND (session_id IS NOT NULL OR code IS NULL OR code NOT IN (${RETRYABLE_SQL}))`
          + ' ORDER BY COALESCE(escalation_attempted_at, 0), updated_at, review_id LIMIT ?',
        limit,
      ))
      return Object.freeze(rows.map(rowOf))
    },

    markEscalated(reviewId: ReviewId, at: EpochMs): boolean {
      if (!Number.isSafeInteger(at) || at < 0) throw new TypeError('dsh-mywork: an acknowledgement needs a clock reading')
      return open().transaction(tx => tx.run(
        `UPDATE ${REVIEW_RUN_TABLE} SET escalated_at = ?, escalation_attempted_at = ?, updated_at = ?`
          + " WHERE review_id = ? AND state = 'failed' AND escalated_at IS NULL",
        at, at, at, reviewId,
      ) > 0)
    },

    markEscalationAttempt(reviewId: ReviewId, at: EpochMs): boolean {
      if (!Number.isSafeInteger(at) || at < 0) throw new TypeError('dsh-mywork: an escalation attempt needs a clock reading')
      return open().transaction(tx => tx.run(
        `UPDATE ${REVIEW_RUN_TABLE} SET escalation_attempted_at = ?, updated_at = ?`
          + " WHERE review_id = ? AND state = 'failed' AND escalated_at IS NULL",
        at, at, reviewId,
      ) > 0)
    },
  })
}

/** The part of a DSH tool call the verdict tool reads. */
interface ToolCallView {
  readonly agent?: { readonly session?: { readonly header?: { readonly id?: unknown } } }
  concludeTurn?(): void
}

/** A tool definition in the shape the DSH tool registry takes. */
export interface ReviewVerdictToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
  readonly output: {
    readonly schema: Readonly<Record<string, unknown>>
    render(args: unknown, value: unknown): { type: 'text'; text: string }[]
  }
  execute(args: unknown, exec: unknown): Promise<{ recorded: boolean; reviewId: string; message: string }>
}

/**
 * The host tool a reviewer states its verdict with.
 *
 * The call is refused — the model sees why — unless it comes from the session
 * a review run bound and that run is under way; an accepted call ends the
 * reviewer's turn, so no further model step is made after the verdict.
 * @param book - the review-run book, resolved per call.
 */
export function createReviewVerdictTool(book: () => ReviewRunBook | undefined): ReviewVerdictToolDefinition {
  const text = (value: unknown): { type: 'text'; text: string }[] => {
    const message = (value as { readonly message?: unknown } | null)?.message
    return [{ type: 'text', text: typeof message === 'string' ? message : '' }]
  }
  return Object.freeze({
    name: REVIEW_VERDICT_TOOL,
    description:
      'State the verdict of the MyWork review this session runs. Call it exactly once, at the end of the review. '
      + '"approve" accepts the change; "reject" asks for another attempt and must explain what to fix in "summary" '
      + 'and "findings"; "escalate" hands the decision to a human and must name the §28 "gate". '
      + 'Only the review session may call it.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['verdict', 'summary'],
      properties: {
        verdict: { type: 'string', enum: ['approve', 'reject', 'escalate'] },
        summary: { type: 'string', description: `One paragraph, at most ${REVIEW_VERDICT_SUMMARY_MAX} characters.` },
        findings: {
          type: 'array',
          description: `At most ${REVIEW_VERDICT_FINDINGS_MAX} findings, one line each.`,
          items: { type: 'string' },
        },
        gate: { type: 'string', enum: [...HUMAN_GATES], description: 'Required with "escalate" only.' },
      },
    }),
    output: Object.freeze({
      schema: Object.freeze({
        type: 'object',
        additionalProperties: false,
        required: ['recorded', 'reviewId', 'message'],
        properties: {
          recorded: { type: 'boolean' },
          reviewId: { type: 'string' },
          message: { type: 'string' },
        },
      }),
      render: (_args: unknown, value: unknown) => text(value),
    }),
    async execute(args: unknown, exec: unknown): Promise<{ recorded: boolean; reviewId: string; message: string }> {
      const call = (exec ?? {}) as ToolCallView
      const sessionId = call.agent?.session?.header?.id
      const opened = book()
      if (opened === undefined) throw new Error('the MyWork review book is not open; no verdict can be recorded')
      const answer = opened.record(typeof sessionId === 'string' ? sessionId as SessionId : '' as SessionId, args)
      if (!answer.ok) throw new Error(`the verdict was not recorded: ${answer.reason}`)
      call.concludeTurn?.()
      return { recorded: true, reviewId: answer.reviewId ?? '', message: `Verdict "${answer.verdict.verdict}" recorded.` }
    },
  })
}

/** The host surface the verdict tool is registered on. */
export interface ReviewVerdictToolHost {
  readonly tools?: { register?(definition: ReviewVerdictToolDefinition): unknown }
}

/**
 * Register the verdict tool on the host, when the host has a tool registry.
 * @returns whether the tool was registered.
 */
export function mountReviewVerdictTool(host: ReviewVerdictToolHost, book: () => ReviewRunBook | undefined): boolean {
  const register = host?.tools?.register
  if (typeof register !== 'function') return false
  register.call(host.tools, createReviewVerdictTool(book))
  return true
}

/** One evidence artifact as the prompt shows it. */
interface RenderedEvidence {
  readonly title: string
  readonly body: string
}

/**
 * Render the reviewer's prompt from the evidence package, bounded.
 *
 * Every artifact is read by its reference; one that cannot be read, or that is
 * larger than its bound, refuses the whole prompt — a reviewer must not judge a
 * package with a hole in it.
 */
export function renderReviewPrompt(input: {
  readonly reviewId: ReviewId
  readonly taskId: TaskId
  readonly attemptId: AttemptId
  readonly headSha: string
  readonly task?: { readonly title?: string; readonly description?: string }
  readonly evidence: readonly { readonly title: string; readonly ref: ArtifactRef }[]
  readonly read: (ref: ArtifactRef) => Uint8Array
}): { readonly ok: true; readonly prompt: string } | { readonly ok: false; readonly code: string; readonly reason: string } {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const rendered: RenderedEvidence[] = []
  let total = 0
  for (const item of input.evidence) {
    let bytes: Uint8Array
    try {
      bytes = input.read(item.ref)
    } catch (error) {
      return { ok: false, code: 'EVIDENCE_UNREADABLE', reason: `${item.title} could not be read: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (!(bytes instanceof Uint8Array)) {
      return { ok: false, code: 'EVIDENCE_UNREADABLE', reason: `${item.title} has no bytes` }
    }
    if (bytes.byteLength > REVIEW_EVIDENCE_ARTIFACT_MAX_BYTES) {
      return { ok: false, code: 'EVIDENCE_TOO_LARGE', reason: `${item.title} is ${bytes.byteLength} bytes, over ${REVIEW_EVIDENCE_ARTIFACT_MAX_BYTES}` }
    }
    total += bytes.byteLength
    if (total > REVIEW_EVIDENCE_TOTAL_MAX_BYTES) {
      return { ok: false, code: 'EVIDENCE_TOO_LARGE', reason: `the evidence is over ${REVIEW_EVIDENCE_TOTAL_MAX_BYTES} bytes in total` }
    }
    let body: string
    try {
      body = decoder.decode(bytes)
    } catch {
      return { ok: false, code: 'EVIDENCE_UNREADABLE', reason: `${item.title} is not UTF-8 text` }
    }
    rendered.push({ title: item.title, body })
  }
  const lines = [
    `You are the independent reviewer of MyWork review ${input.reviewId}.`,
    `Task ${input.taskId}, attempt ${input.attemptId}, head ${input.headSha}.`,
    '',
    'Review the change in this read-only checkout. You cannot and must not modify files.',
    'The verification gates of this attempt already passed; judge whether the change does what the task asks, correctly and safely.',
    `When you are done, call the ${REVIEW_VERDICT_TOOL} tool exactly once. Your verdict counts only through that tool.`,
    '',
  ]
  if (input.task?.title !== undefined) lines.push('## Task', input.task.title, ...(input.task.description ? ['', input.task.description] : []), '')
  for (const item of rendered) lines.push(`## ${item.title}`, '```', item.body, '```', '')
  return { ok: true, prompt: lines.join('\n') }
}

/** What became of one review the runner was handed. */
export type ReviewRunOutcome =
  /** The verdict was ruled through the review path. */
  | 'ruled'
  /** The review already had a run; nothing was started. */
  | 'duplicate'
  /** The runner could not take the review on; nothing was claimed or started. */
  | 'refused'
  /** The run ended without a verdict the path could execute. */
  | 'failed'
  /**
   * The review became a human escalation (T05-D2b): either the reviewer stated the
   * structured `escalate` verdict, or the escalation sweep turned the run's terminal
   * failure into durable `needs-attention` evidence. The durable record of the
   * escalation is the attention artifact/audit (and the decision, for a verdict);
   * this outcome is the in-memory step that made it.
   */
  | 'escalated'

/**
 * What the escalation sweep did about a failed run (T05-D2b).
 *
 * - `raised` — the attention record (and, for a reviewer verdict, the decision) was
 *   written; replay reaches the same marker.
 * - `deferred` — a cause that may pass stopped the pass, the run keeps its failed
 *   row and the next `admit()`/`reconcile()` retries it.
 * - `unavailable` — no escalation carrier is composed, so the terminal failure keeps
 *   the pre-D2b behaviour and only this marker says why nothing was written.
 * - `skipped` — there is nothing this sweep may do: the review line moved on (it is
 *   already escalated, or approved and handled by the catch-up), or the claim is not
 *   this failed run's to move.
 */
export type ReviewRunEscalation = 'raised' | 'deferred' | 'unavailable' | 'skipped'

/** One step of the runner, as the surface records it. */
export interface ReviewRunRecord {
  readonly at: EpochMs
  readonly reviewId: string
  readonly taskId: string
  readonly outcome: ReviewRunOutcome
  readonly code?: string
  readonly reason: string
  readonly verdict?: ReviewRunVerdict['verdict']
  /** What a sweep step did about a failed run; absent on the ordinary run steps. */
  readonly escalation?: ReviewRunEscalation
}

/** Counters over every step the runner recorded. */
export interface ReviewRunStats {
  readonly ruled: number
  readonly duplicate: number
  readonly refused: number
  readonly failed: number
  /** Steps that became human escalations (T05-D2b). */
  readonly escalated: number
  /** Sweep steps whose escalation was deferred to a later pass (T05-D2b). */
  readonly escalationDeferred: number
  readonly byCode: Readonly<Record<string, number>>
}

/** The reviewer identity's declaration, as the team state holds it. */
export interface ReviewerDeclaration {
  /** Permissions of the reviewer's blueprint; the queue refuses an implementation-write one. */
  readonly permissions: readonly Permission[]
  /** Agent preset of the reviewer's blueprint. */
  readonly preset?: string
}

/** Everything the runner drives. */
export interface ReviewRunnerDeps {
  readonly store: () => MyWorkStore | undefined
  readonly queue: () => ReviewQueue | undefined
  readonly launch: () => ReviewLaunch | undefined
  /**
   * The carrier a failed or escalated review leaves its durable attention through
   * (T05-D2b).
   *
   * Production always supplies it. Absent (a direct unit test, a legacy composition),
   * the runner keeps the pre-D2b observable behaviour: a terminal failure leaves the
   * review where it is, a reviewer's `escalate` verdict fails with `ESCALATION_HELD`,
   * and a sweep step records `escalation: 'unavailable'` rather than inventing a
   * marker.
   */
  readonly escalation?: ReviewEscalationPort
  readonly book: ReviewRunBook
  /** A run port for one review, whose session book binds the session to that review. */
  readonly runs: (sessions: AttemptRunSessionBook) => AttemptRunPort
  /** Bind a reviewer session to its run in the request book (§30). */
  readonly requests: { registerReview(sessionId: SessionId, runId: string): void }
  /** The declaration of one reviewer identity under one blueprint; absent when it is not declared. */
  readonly reviewer: (agentId: string, blueprintId: string) => ReviewerDeclaration | undefined
  /** Read one evidence artifact's bytes; throws when it cannot. */
  readonly artifact: (ref: ArtifactRef) => Uint8Array
  /** The task's title and description, when the graph can say. */
  readonly task?: (taskId: TaskId) => Promise<{ readonly title?: string; readonly description?: string } | undefined>
  /**
   * The §30 limits of the reviewed workspace, whose `maxReviewLoops` bounds what a
   * rejection may reopen. Absent, or answering nothing, leaves the queue's own
   * default in force; a read that throws keeps the verdict for a later pass.
   */
  readonly budget?: (workspaceId: WorkspaceId) => BudgetLimits | undefined
  /**
   * The head the checkout stands on. When given, a checkout that moved past the
   * reviewed head starts no session: the reviewer would read another change than
   * the diff it is shown.
   */
  readonly readHead?: (path: string) => Promise<string>
  /** Declared workspace directory resolver, used when reviewing `no-worktree` attempts without a checkout. */
  readonly workspaceRoot?: (workspaceId: WorkspaceId) => string | undefined | Promise<string | undefined>
  /** Epoch of this leadership, for the attempt a rejection opens. */
  readonly controllerEpoch: () => ControllerEpoch | undefined
  /** Lease window of the attempt a rejection opens. */
  readonly leaseMs: number
  readonly clock?: ClockPort
}

/** What one reconcile pass may do. */
export interface ReviewRunReconcileOptions {
  /**
   * Whether new model work may start. A pass under an admission hold rules
   * recorded verdicts and adopts sessions already under way, and restarts no run
   * that never reached its session. Default true.
   */
  readonly admitting?: boolean
}

/** The runner. */
export interface ReviewRunner {
  /**
   * Take on one admission. `undefined` for an admission that is not a review,
   * so the caller routes it as before. Never rejects.
   */
  admit(admission: SchedulerAdmission): Promise<ReviewRunRecord | undefined>
  /**
   * Finish what is left: rule a recorded verdict, adopt a bound session, and
   * restart a run that never reached its session. Safe to repeat; never rejects.
   */
  reconcile(options?: ReviewRunReconcileOptions): Promise<readonly ReviewRunRecord[]>
  entries(): readonly ReviewRunRecord[]
  stats(): ReviewRunStats
}

/** Size of the retained window. */
export const REVIEW_RUN_CAPACITY = 64

/**
 * Most terminal failures one escalation sweep takes on (T05-D2b).
 *
 * The bound is safe because the sweep acknowledges what it finishes: a completed
 * escalation retires its row (`markEscalated`) and a failed attempt rotates it behind
 * the untouched rows (`markEscalationAttempt`), so the next pass reaches the rows this
 * one did not. The limit keeps a single pass cheap and bounded (16 rows) while still
 * guaranteeing eventual attention for every terminal failure, however large the
 * history; 16 is also the probe size the starvation fix was reproduced at.
 */
export const ESCALATION_SWEEP_LIMIT = 16

/**
 * Longest detail an escalation record carries into the durable attention artifact.
 *
 * A run's stored reason is already bounded by `settle` (2,000 characters) and a
 * verdict summary by {@link REVIEW_VERDICT_SUMMARY_MAX}; the findings appended to it
 * are not, so the assembled detail is cut here before it is stored. The full findings
 * remain in the verdict JSON of the run row.
 */
const ESCALATION_DETAIL_MAX = 4_000

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** What the runner knows of a row it settles: the state it read, when it read one. */
interface RunRef {
  readonly reviewId: string
  readonly taskId: string
  readonly state?: ReviewRunState
}

/** One run to start: the review as the queue holds it, and who reviews it. */
interface RunStart {
  readonly reviewId: ReviewId
  readonly claim: ReviewClaim
  readonly reviewerId: string
  readonly preset: string
  readonly actor: ReviewActor
}

/**
 * Create the autonomous reviewer.
 * @param deps - store, queue, review path, book, run ports, declarations, evidence.
 */
export function createReviewRunner(deps: ReviewRunnerDeps): ReviewRunner {
  const clock = deps.clock ?? systemClock
  const ring: ReviewRunRecord[] = []
  const counters = { ruled: 0, duplicate: 0, refused: 0, failed: 0, escalated: 0, escalationDeferred: 0 }
  const byCode = new Map<string, number>()
  /** Reviews this process is driving now; a second admission of one is a duplicate. */
  const inFlight = new Set<string>()

  function record(entry: Omit<ReviewRunRecord, 'at'>): ReviewRunRecord {
    const frozen = Object.freeze({ at: clock.now(), ...entry })
    ring.push(frozen)
    if (ring.length > REVIEW_RUN_CAPACITY) ring.shift()
    counters[frozen.outcome] += 1
    if (frozen.escalation === 'deferred') counters.escalationDeferred += 1
    if (frozen.code !== undefined) byCode.set(frozen.code, (byCode.get(frozen.code) ?? 0) + 1)
    return frozen
  }

  function metaOf(reviewId: string, step: string): OperationMeta {
    return defineOperationMeta({ operationId: `${reviewRunId(reviewId)}:${step}`, correlationId: REVIEW_RUN_CORRELATION_ID })
  }

  /**
   * Settle the run as failed and record it. The update is conditioned on the
   * state the runner read, so a stale pass cannot overwrite what another writer
   * recorded meanwhile — a verdict above all.
   */
  function failed(row: RunRef, code: string, reason: string): ReviewRunRecord {
    try {
      if (!deps.book.settle(row.reviewId as ReviewId, 'failed', code, reason, row.state)) {
        reason += `; the run had moved on from "${row.state ?? 'its read state'}", so it was left as it is`
      }
    } catch (error) {
      reason += `; the run could not be settled: ${describe(error)}`
    }
    return record({ reviewId: row.reviewId, taskId: row.taskId, outcome: 'failed', code, reason })
  }

  /**
   * Keep a bound run or recorded verdict for a later pass. A refusal that can pass — the path
   * is not composed, this controller does not lead, another writer moved the
   * review, an adapter failed — must not discard what the reviewer already
   * decided; the review path resumes from the state the review and task are in.
   */
  function held(row: ReviewRunRow, code: string, reason: string): ReviewRunRecord {
    return record({
      reviewId: row.reviewId, taskId: row.taskId, outcome: 'refused', code,
      ...(row.verdict === undefined ? {} : { verdict: row.verdict.verdict }),
      reason: row.verdict === undefined
        ? `${reason}; the bound session is kept for observation on the next pass`
        : `${reason}; the verdict is kept and the next pass rules it again`,
    })
  }

  function retryable(code: string): boolean {
    return (REVIEW_RUN_RETRYABLE_CODES as readonly string[]).includes(code)
  }

  /** The session book of one review's run port. */
  function sessionsOf(reviewId: ReviewId): AttemptRunSessionBook {
    return {
      register(sessionId: SessionId): void {
        deps.book.bind(reviewId, sessionId)
        deps.requests.registerReview(sessionId, reviewRunId(reviewId))
      },
    }
  }

  /** Resolved filesystem target of the reviewed attempt (`git` worktree vs `no-worktree` workspace). */
  type ReviewTarget =
    | { readonly kind: 'git'; readonly path: string; readonly branch: string; readonly baseSha: string }
    | { readonly kind: 'no-worktree'; readonly workspacePath?: string }
    | { readonly kind: 'missing-worktree' }
    | { readonly kind: 'unexpected-worktree'; readonly path: string }

  async function resolveReviewTarget(attemptId: AttemptId, workspaceId: WorkspaceId): Promise<ReviewTarget> {
    const store = deps.store()
    if (store === undefined) return { kind: 'missing-worktree' }
    const row = store.transaction(tx => ({
      attempt: readAttempt(tx, attemptId),
      worktree: readAttemptWorktree(tx, attemptId),
    }))
    if (requiresWorktree(row.attempt?.workType)) {
      if (row.worktree === undefined) return { kind: 'missing-worktree' }
      return { kind: 'git', path: row.worktree.path, branch: row.worktree.branch, baseSha: row.worktree.baseSha }
    }
    if (row.worktree !== undefined) return { kind: 'unexpected-worktree', path: row.worktree.path }
    let root: string | undefined
    try {
      root = await deps.workspaceRoot?.(workspaceId)
    } catch {
      root = undefined
    }
    return {
      kind: 'no-worktree',
      ...(typeof root === 'string' && root.trim() !== '' ? { workspacePath: root } : {}),
    }
  }

  /**
   * The reviewed head of one review, read from its evidence package when readable.
   *
   * A reviewer's escalation decision is bound to the artifact the reviewer saw, so
   * the head comes from the queue's frozen evidence package (§19, §32) rather than
   * from a row this runner happens to hold; a package that no longer matches its
   * fingerprint is a hard read (the queue throws), which degrades to the claim's own
   * head — the same artifact identity, read from the row — rather than losing the
   * escalation.
   */
  function reviewedHeadOf(reviewId: string, claim: ReviewClaim | undefined): string | undefined {
    try {
      const evidence = deps.queue()?.evidenceOf(reviewId as ReviewId)
      const head = evidence?.reviewed?.headSha
      if (typeof head === 'string' && head.trim() !== '') return head
    } catch {
      // Fall through to the claim: the escalation must not fail because a package
      // moved under its fingerprint.
    }
    return claim?.headSha
  }

  /** The summary and findings of a recorded verdict, as the human's question reads them. */
  function verdictBody(verdict: ReviewRunVerdict): { readonly summary: string; readonly detail: string } {
    const summary = verdict.summary.slice(0, REVIEW_VERDICT_SUMMARY_MAX)
    const findings = verdict.findings.length === 0 ? '' : `\n- ${verdict.findings.join('\n- ')}`
    return { summary, detail: `${summary}${findings}`.slice(0, ESCALATION_DETAIL_MAX) }
  }

  /** The detail a terminal reviewer failure leaves for the human. */
  function failureDetail(row: ReviewRunRow): string {
    const code = row.code ?? 'no code'
    const why = row.reason === undefined ? 'no reason recorded' : row.reason
    return `the reviewer run of review "${row.reviewId}" ended without a verdict the review path can rule (${code}): ${why}`
      .slice(0, ESCALATION_DETAIL_MAX)
  }

  /** What one raise through the escalation carrier answered. */
  type EscalationRaise =
    | { readonly ok: 'raised' }
    | { readonly ok: 'refused'; readonly code: string; readonly reason: string }

  /**
   * Raise one escalation through the composed carrier.
   *
   * Never throws: a carrier refusal is answered as its §42 code and a thrown carrier
   * as `ADAPTER_UNAVAILABLE`, so neither escapes the runner boundary. The facts are
   * assembled here — the carrier reads only the store and the decision store.
   */
  async function raiseEscalation(
    row: ReviewRunRow,
    claim: ReviewClaim | undefined,
    escalation: ReviewEscalationPort,
    facts: {
      readonly reason: ReviewEscalationFacts['reason']
      readonly gate?: ReviewEscalationFacts['gate']
      readonly code?: string
      readonly detail: string
    },
    step: string,
  ): Promise<EscalationRaise> {
    const headSha = reviewedHeadOf(row.reviewId, claim)
    const assembled: ReviewEscalationFacts = {
      reviewId: row.reviewId,
      taskId: row.taskId,
      attemptId: row.attemptId,
      workspaceId: row.workspaceId,
      ...(headSha === undefined ? {} : { headSha }),
      reason: facts.reason,
      ...(facts.gate === undefined ? {} : { gate: facts.gate }),
      ...(facts.code === undefined ? {} : { code: facts.code }),
      detail: facts.detail,
      at: clock.now(),
    }
    try {
      const raised = await escalation.raise(assembled, metaOf(row.reviewId, step))
      return raised.ok
        ? { ok: 'raised' }
        : { ok: 'refused', code: raised.error.code, reason: raised.error.message }
    } catch (error) {
      return { ok: 'refused', code: 'ADAPTER_UNAVAILABLE', reason: `the escalation carrier threw: ${describe(error)}` }
    }
  }

  /**
   * Rule an `escalate` verdict (T05-D2b).
   *
   * The reviewer acted within its authority: it named a §28 gate, and the review path
   * already knows how to turn that verdict into durable attention
   * (`ReviewLaunch.rule` with reason `review-escalated`). What the runner adds is the
   * second durable record — the attention artifact/audit and the human decision —
   * through the escalation carrier, under deterministic identities, so a crash
   * between the two halves is healed by replay rather than duplicated.
   *
   * The crash-heal edge is explicit: a previous pass ruled the escalation and died
   * before the carrier ran, leaving the claim `escalated` and the book row `verdict`;
   * that pass re-runs this one, skips `launch.rule` (which would refuse a terminal
   * review), and only raises the carrier.
   *
   * Without a carrier the pre-D2b behaviour stands (`ESCALATION_HELD`, the verdict
   * kept in the run): a deployment that cannot record the human decision must not
   * move the task into an attention lane it cannot support.
   */
  async function ruleEscalate(row: ReviewRunRow, actor: ReviewActor): Promise<ReviewRunRecord> {
    const verdict = row.verdict
    if (verdict === undefined) return failed(row, 'NO_VERDICT', 'the reviewer ended without a valid verdict')
    const gate = verdict.gate
    if (gate === undefined) return failed(row, 'NO_VERDICT', 'the reviewer escalated without naming a §28 gate')
    const escalation = deps.escalation
    if (escalation === undefined) {
      return failed(
        row,
        'ESCALATION_HELD',
        `the reviewer escalated on gate "${gate}", and this deployment composes no escalation carrier, so the durable `
          + 'attention and the human decision cannot be recorded; the verdict is kept in the run and the review stays as it is',
      )
    }
    const launch = deps.launch()
    const queue = deps.queue()
    if (launch === undefined || queue === undefined) {
      return held(row, 'ADAPTER_UNAVAILABLE', 'the review path is not composed, so the escalation cannot be ruled now')
    }
    let claim = queue.reviewOf(row.reviewId)
    if (claim === undefined) return failed(row, 'TASK_CONFLICT', `review "${row.reviewId}" no longer exists`)
    const body = verdictBody(verdict)
    const meta = metaOf(row.reviewId, 'escalate')
    let reason = ''
    if (claim.state !== 'escalated') {
      let answer: Result<ReviewLaunchRecord>
      try {
        answer = await launch.rule({
          reviewId: row.reviewId,
          expectedRevision: claim.revision,
          verdict: 'escalate',
          actor,
          gate,
          attentionReason: 'review-escalated',
          detail: body.detail,
          reason: body.summary.slice(0, 200),
          meta,
        })
      } catch (error) {
        return held(row, 'ADAPTER_UNAVAILABLE', `the review path threw while escalating: ${describe(error)}`)
      }
      if (!answer.ok) {
        const refused = `the review path refused the escalation: ${answer.error.message}`
        return retryable(answer.error.code) ? held(row, answer.error.code, refused) : failed(row, answer.error.code, refused)
      }
      reason = answer.value.reason
      claim = queue.reviewOf(row.reviewId) ?? claim
    }
    const raised = await raiseEscalation(
      row,
      claim,
      escalation,
      { reason: 'review-escalated', gate, detail: body.detail },
      'escalate-attention',
    )
    if (raised.ok === 'refused') {
      // The verdict is kept in the run (`verdict`), so the next pass rules it again;
      // the review path is already durable and replay-safe.
      return record({
        reviewId: row.reviewId,
        taskId: row.taskId,
        outcome: 'refused',
        code: raised.code,
        verdict: 'escalate',
        escalation: 'deferred',
        reason: `${raised.reason}; the verdict is kept and the next pass raises the attention again`,
      })
    }
    let entryReason = claim.state === 'escalated' && reason === ''
      ? `review "${row.reviewId}" was already escalated on gate "${gate}"; the durable attention and human decision are recorded now (the crash between the two halves is healed)`
      : `${reason}; the reviewer's gate "${gate}" became durable attention and a human decision, and the review is "escalated"`
    try {
      deps.book.settle(row.reviewId, 'ruled', undefined, entryReason, 'verdict')
    } catch (error) {
      entryReason += `; the run could not be settled: ${describe(error)}`
    }
    return record({
      reviewId: row.reviewId,
      taskId: row.taskId,
      outcome: 'escalated',
      verdict: 'escalate',
      escalation: 'raised',
      reason: entryReason,
    })
  }

  /** Rule the verdict a run recorded, then settle the run. */
  async function rule(row: ReviewRunRow, actor: ReviewActor): Promise<ReviewRunRecord> {
    const verdict = row.verdict
    if (verdict === undefined) return failed(row, 'NO_VERDICT', 'the reviewer ended without a valid verdict')
    // T05-D2b: a reviewer's escalation is no longer held. It goes through the review
    // path (which owns the task/review move and the catalogue reason) and then through
    // the escalation carrier (which owns the durable attention and the decision).
    if (verdict.verdict === 'escalate') return await ruleEscalate(row, actor)
    const launch = deps.launch()
    const queue = deps.queue()
    if (launch === undefined || queue === undefined) {
      return held(row, 'ADAPTER_UNAVAILABLE', 'the review path is not composed, so the verdict cannot be ruled now')
    }
    const claim = queue.reviewOf(row.reviewId)
    if (claim === undefined) return failed(row, 'TASK_CONFLICT', `review "${row.reviewId}" no longer exists`)
    const target = await resolveReviewTarget(row.attemptId, claim.workspaceId)
    if (target.kind === 'missing-worktree') return failed(row, 'NO_WORKTREE', `attempt "${row.attemptId}" holds no worktree row`)
    if (target.kind === 'unexpected-worktree') {
      return failed(row, 'CONTRACT_MISMATCH', `no-worktree attempt "${row.attemptId}" unexpectedly holds worktree "${target.path}"`)
    }
    const worktree = target.kind === 'git'
      ? { worktreeId: row.attemptId, cwd: target.path, baseSha: target.baseSha }
      : undefined
    const meta = metaOf(row.reviewId, `rule:${verdict.verdict}`)
    const findings = verdict.findings.length === 0 ? verdict.summary : `${verdict.summary}\n- ${verdict.findings.join('\n- ')}`
    let answer: Result<ReviewLaunchRecord>
    try {
      if (verdict.verdict === 'approve') {
        answer = await launch.rule({
          reviewId: row.reviewId,
          expectedRevision: claim.revision,
          verdict: 'approve',
          actor,
          ...(worktree === undefined ? {} : { worktree }),
          meta,
        })
      } else {
        const controllerEpoch = deps.controllerEpoch()
        if (controllerEpoch === undefined) {
          return held(row, 'NOT_LEADER', 'this controller does not lead, so the attempt a rejection opens has no epoch')
        }
        let budget: BudgetLimits | undefined
        try {
          budget = deps.budget?.(row.workspaceId)
        } catch (error) {
          return held(row, 'ADAPTER_UNAVAILABLE', `the limits of workspace "${row.workspaceId}" cannot be read: ${describe(error)}`)
        }
        answer = await launch.rule({
          reviewId: row.reviewId,
          expectedRevision: claim.revision,
          verdict: 'reject',
          actor,
          ...(worktree === undefined ? {} : { worktree }),
          findings: { summary: findings.slice(0, REVIEW_VERDICT_SUMMARY_MAX) },
          reason: verdict.summary.slice(0, 200),
          controllerEpoch,
          leaseMs: deps.leaseMs,
          ...(budget === undefined ? {} : { budget }),
          meta,
        })
      }
    } catch (error) {
      return held(row, 'ADAPTER_UNAVAILABLE', `the review path threw: ${describe(error)}`)
    }
    if (!answer.ok) {
      const reason = `the review path refused the ${verdict.verdict}: ${answer.error.message}`
      return retryable(answer.error.code) ? held(row, answer.error.code, reason) : failed(row, answer.error.code, reason)
    }
    let reason = answer.value.reason
    try {
      deps.book.settle(row.reviewId, 'ruled', undefined, answer.value.reason, 'verdict')
    } catch (error) {
      reason += `; the run could not be settled: ${describe(error)}`
    }
    return record({ reviewId: row.reviewId, taskId: row.taskId, outcome: 'ruled', verdict: verdict.verdict, reason })
  }

  /** How a run ended, as a code and a sentence. */
  function howOf(answer: Result<AttemptRunAnswer>): { readonly code: string; readonly reason: string } {
    if (!answer.ok) return { code: answer.error.code, reason: `the run was refused: ${answer.error.message}` }
    if (isAttemptRunStateUnknown(answer.value)) {
      return { code: 'RUN_INTERRUPTED', reason: `the end of the run is unknown: ${answer.value.reason}` }
    }
    // T08-C widens `AttemptRunAnswer` with a yield: a reviewer run that stopped for
    // a person settled nothing, so it is an interrupted run here, not a verdict.
    if (isAttemptRunYielded(answer.value)) {
      return { code: 'RUN_INTERRUPTED', reason: `the run yielded to decision "${answer.value.decisionId}"` }
    }
    return {
      code: 'ADAPTER_UNAVAILABLE',
      reason: `the run ended "${answer.value.outcome}"${answer.value.reason === undefined ? '' : `: ${answer.value.reason}`}`,
    }
  }

  /**
   * Finish a run whose port answered: rule its verdict, preserve an unknown end,
   * or fail a confirmed terminal run. A run that
   * never bound its session never prompted the model (the binding precedes the
   * prompt), so it fails with the code of the cause, and a cause that can pass
   * lets a later pass start it again; an unreadable bound run may still be working.
   */
  async function finish(reviewId: ReviewId, taskId: string, answer: Result<AttemptRunAnswer>, actor: ReviewActor): Promise<ReviewRunRecord> {
    const row = deps.book.read(reviewId)
    if (row === undefined) return record({ reviewId, taskId, outcome: 'failed', code: 'NO_RUN', reason: 'the run row vanished' })
    // A recorded verdict stands on its own: it came from the bound session through
    // the structured tool, and how the session ended afterwards does not change it.
    if (row.state === 'verdict') return await rule(row, actor)
    const how = howOf(answer)
    if (row.state === 'running' && (!answer.ok || isAttemptRunStateUnknown(answer.value) || isAttemptRunYielded(answer.value))) {
      return held(row, 'RUN_INTERRUPTED', how.reason)
    }
    if (row.state === 'starting') return failed(row, how.code, `the reviewer session never started; ${how.reason}`)
    return failed(row, 'NO_VERDICT', `the reviewer stated no verdict; ${how.reason}`)
  }

  function actorOf(agentId: string, permissions: readonly Permission[]): ReviewActor {
    return Object.freeze({ kind: 'agent', grant: Object.freeze({ agentId, permissions: Object.freeze([...permissions]) }) }) as ReviewActor
  }

  /**
   * Start the reviewer session of a run the book holds in `starting`.
   *
   * The review is walked to `reviewing` first — claimed when it is queued, begun
   * when it is claimed — because `reviewing` is the queue's "a session may
   * start". A review another reviewer holds, or one past `reviewing`, starts
   * nothing.
   */
  async function startRun(start: RunStart): Promise<ReviewRunRecord> {
    const { reviewId, actor } = start
    const row: RunRef = { reviewId, taskId: String(start.claim.taskId), state: 'starting' }
    const queue = deps.queue()
    if (queue === undefined) return failed(row, 'ADAPTER_UNAVAILABLE', 'the review queue is not composed')
    let revision = start.claim.revision
    let state = start.claim.state
    if (state === 'queued') {
      let claimed: Result<ReviewProgress>
      try {
        claimed = queue.claimReview({ reviewId, expectedRevision: revision, actor, meta: metaOf(reviewId, 'claim') })
      } catch (error) {
        return failed(row, 'ADAPTER_UNAVAILABLE', `the review queue threw while claiming: ${describe(error)}`)
      }
      if (!claimed.ok) return failed(row, claimed.error.code, `the review could not be claimed: ${claimed.error.message}`)
      revision = claimed.value.claim.revision
      state = claimed.value.claim.state
    } else if (start.claim.reviewerId !== start.reviewerId) {
      return failed(row, 'TASK_CONFLICT', `the review is held by "${String(start.claim.reviewerId)}", not by "${start.reviewerId}"`)
    }
    if (state === 'claimed') {
      let began: Result<ReviewProgress>
      try {
        began = queue.beginReviewing({ reviewId, expectedRevision: revision, meta: metaOf(reviewId, 'begin') })
      } catch (error) {
        return failed(row, 'ADAPTER_UNAVAILABLE', `the review queue threw while starting the review: ${describe(error)}`)
      }
      if (!began.ok) return failed(row, began.error.code, `the review could not start: ${began.error.message}`)
      state = began.value.claim.state
    }
    if (state !== 'reviewing') return failed(row, 'TASK_CONFLICT', `the review is "${state}", not under way`)
    const scope = queue.scopeOf(reviewId)
    if (scope === undefined) return failed(row, 'EVIDENCE_UNREADABLE', 'the claimed review has no evidence package')
    if (scope.permission !== REVIEW_PERMISSION) {
      return failed(row, 'SECURITY_DENIED', `the review scope asks for "${scope.permission}", not the read-only policy a reviewer runs under`)
    }
    const attemptId = start.claim.attemptId
    const target = await resolveReviewTarget(attemptId, start.claim.workspaceId)
    if (target.kind === 'missing-worktree') return failed(row, 'NO_WORKTREE', `attempt "${attemptId}" holds no worktree row`)
    if (target.kind === 'unexpected-worktree') {
      return failed(row, 'CONTRACT_MISMATCH', `no-worktree attempt "${attemptId}" unexpectedly holds worktree "${target.path}"`)
    }
    const evidence = scope.evidence
    let runTarget:
      | { readonly worktree: { readonly path: string; readonly branch: string; readonly baseSha: string; readonly headSha: string } }
      | { readonly workspacePath: string }
    if (target.kind === 'git') {
      if (deps.readHead !== undefined) {
        let head: string
        try {
          head = await deps.readHead(target.path)
        } catch (error) {
          return failed(row, 'ADAPTER_UNAVAILABLE', `the head of the checkout cannot be read: ${describe(error)}`)
        }
        if (head !== evidence.reviewed.headSha) {
          return failed(
            row,
            'TASK_CONFLICT',
            `the checkout stands on ${head}, not on the reviewed head ${evidence.reviewed.headSha}; the reviewer would read another change than its diff`,
          )
        }
      }
      runTarget = {
        worktree: { path: target.path, branch: target.branch, baseSha: target.baseSha, headSha: evidence.reviewed.headSha },
      }
    } else {
      if (target.workspacePath === undefined) {
        return failed(row, 'CONTRACT_MISMATCH', `workspace "${start.claim.workspaceId}" declares no directory for no-worktree review "${reviewId}"`)
      }
      runTarget = { workspacePath: target.workspacePath }
    }
    let task: { readonly title?: string; readonly description?: string } | undefined
    try {
      task = await deps.task?.(start.claim.taskId)
    } catch {
      task = undefined
    }
    const prompt = renderReviewPrompt({
      reviewId,
      taskId: start.claim.taskId,
      attemptId,
      headSha: evidence.reviewed.headSha,
      ...(task === undefined ? {} : { task }),
      evidence: [
        ...(evidence.diff === undefined ? [] : [{ title: 'Diff', ref: evidence.diff }]),
        { title: 'Worker report', ref: evidence.workerReport },
        ...evidence.gates.map((ref, index) => ({ title: `Gate result ${index + 1}`, ref })),
      ],
      read: deps.artifact,
    })
    if (!prompt.ok) return failed(row, prompt.code, prompt.reason)
    let answer: Result<AttemptRunAnswer>
    try {
      answer = await deps.runs(sessionsOf(reviewId)).run(
        {
          runId: reviewRunId(reviewId),
          attemptId,
          ...runTarget,
          frozen: Object.freeze({}),
          scope: Object.freeze({ agentPreset: start.preset, permission: REVIEW_PERMISSION }),
          prompt: prompt.prompt,
        },
        metaOf(reviewId, 'run'),
      )
    } catch (error) {
      answer = fail(new MyWorkError('ADAPTER_UNAVAILABLE', `the reviewer session threw: ${describe(error)}`), metaOf(reviewId, 'run'))
    }
    return await finish(reviewId, row.taskId, answer, actor)
  }

  async function admit(admission: SchedulerAdmission): Promise<ReviewRunRecord | undefined> {
    if (admission?.kind !== 'review') return undefined
    const reviewId = admission.reviewId
    const taskId = String(admission.taskId)
    if (typeof reviewId !== 'string' || reviewId === '') {
      return record({ reviewId: '', taskId, outcome: 'refused', code: 'CONTRACT_MISMATCH', reason: 'a review admission names no review' })
    }
    if (inFlight.has(reviewId)) {
      return record({ reviewId, taskId, outcome: 'duplicate', reason: 'the review is being run by this process' })
    }
    const queue = deps.queue()
    if (queue === undefined || deps.launch() === undefined || deps.store() === undefined) {
      return record({ reviewId, taskId, outcome: 'refused', code: 'ADAPTER_UNAVAILABLE', reason: 'the review path is not composed' })
    }
    const declared = deps.reviewer(String(admission.agentId), String(admission.blueprintId))
    if (declared === undefined) {
      return record({
        reviewId, taskId, outcome: 'refused', code: 'AGENT_UNKNOWN',
        reason: `reviewer "${admission.agentId}" with blueprint "${admission.blueprintId}" is not declared, so no grant can be stated`,
      })
    }
    const preset = typeof declared.preset === 'string' && declared.preset.trim() !== '' ? declared.preset : undefined
    if (preset === undefined) {
      return record({
        reviewId, taskId, outcome: 'refused', code: 'AGENT_PRESET_UNKNOWN',
        reason: `blueprint "${admission.blueprintId}" names no session preset; a reviewer must not run under a guessed one`,
      })
    }
    const claim = queue.reviewOf(reviewId as ReviewId)
    if (claim === undefined || claim.state !== 'queued') {
      return record({
        reviewId, taskId, outcome: 'refused', code: 'TASK_CONFLICT',
        reason: claim === undefined ? 'no such review' : `the review is "${claim.state}", not queued`,
      })
    }
    inFlight.add(reviewId)
    try {
      let begun: 'started' | 'reopened' | 'exists'
      try {
        begun = deps.book.begin({
          reviewId: reviewId as ReviewId,
          taskId: claim.taskId,
          attemptId: claim.attemptId,
          workspaceId: claim.workspaceId,
          reviewerId: String(admission.agentId),
          blueprintId: String(admission.blueprintId),
          preset,
        })
      } catch (error) {
        return record({ reviewId, taskId, outcome: 'refused', code: 'ADAPTER_UNAVAILABLE', reason: `the review-run book refused: ${describe(error)}` })
      }
      if (begun === 'exists') return record({ reviewId, taskId, outcome: 'duplicate', reason: 'the review already has a run' })
      return await startRun({
        reviewId: reviewId as ReviewId,
        claim,
        reviewerId: String(admission.agentId),
        preset,
        actor: actorOf(String(admission.agentId), declared.permissions),
      })
    } catch (error) {
      return await finish(reviewId as ReviewId, taskId,
        fail(new MyWorkError('ADAPTER_UNAVAILABLE', `the review run threw: ${describe(error)}`), metaOf(reviewId, 'run')),
        actorOf(String(admission.agentId), declared.permissions))
    } finally {
      inFlight.delete(reviewId)
    }
  }

  async function reconcile(options: ReviewRunReconcileOptions = {}): Promise<readonly ReviewRunRecord[]> {
    const admitting = options.admitting ?? true
    const records: ReviewRunRecord[] = []
    let rows: readonly ReviewRunRow[]
    try {
      rows = [...deps.book.pending(), ...deps.book.retryable()]
    } catch (error) {
      return Object.freeze([record({ reviewId: '', taskId: '', outcome: 'refused', code: 'ADAPTER_UNAVAILABLE', reason: `the review-run book cannot be read: ${describe(error)}` })])
    }
    for (const row of rows) {
      if (inFlight.has(row.reviewId)) continue
      inFlight.add(row.reviewId)
      let actor: ReviewActor | undefined
      try {
        const declared = deps.reviewer(row.reviewerId, row.blueprintId)
        if (declared === undefined) {
          // A failed run stays failed; one under way cannot go on without a grant.
          if (row.state !== 'failed') {
            records.push(failed(row, 'AGENT_UNKNOWN', `reviewer "${row.reviewerId}" is no longer declared, so its grant cannot be stated`))
          }
          continue
        }
        actor = actorOf(row.reviewerId, declared.permissions)
        if (row.state === 'verdict') {
          records.push(await rule(row, actor))
        } else if (row.sessionId === undefined) {
          // No session was bound, so the model was never prompted (the binding
          // precedes the prompt): starting the run again is not a second review.
          // It is new model work, so an admission hold defers it.
          if (!admitting) continue
          const claim = deps.queue()?.reviewOf(row.reviewId)
          if (claim === undefined) {
            records.push(failed(row, 'TASK_CONFLICT', `review "${row.reviewId}" is not readable, so its run cannot start again`))
            continue
          }
          if (!deps.book.reopen(row.reviewId)) continue
          records.push(await startRun({ reviewId: row.reviewId, claim, reviewerId: row.reviewerId, preset: row.preset, actor }))
        } else {
          const target = await resolveReviewTarget(row.attemptId, row.workspaceId)
          if (target.kind === 'missing-worktree') {
            records.push(failed(row, 'NO_WORKTREE', 'the interrupted reviewer session cannot be adopted: its checkout is gone'))
            continue
          }
          if (target.kind === 'unexpected-worktree') {
            records.push(failed(row, 'CONTRACT_MISMATCH', `no-worktree attempt "${row.attemptId}" unexpectedly holds worktree "${target.path}"`))
            continue
          }
          const answer = await deps.runs(sessionsOf(row.reviewId)).resume(
            {
              runId: row.runId,
              attemptId: row.attemptId,
              sessionId: row.sessionId,
              scope: Object.freeze({ agentPreset: row.preset, permission: REVIEW_PERMISSION }),
            },
            metaOf(row.reviewId, 'resume'),
          )
          records.push(await finish(row.reviewId, row.taskId, answer, actor))
        }
      } catch (error) {
        const reason = `the review run could not be observed: ${describe(error)}`
        records.push(actor === undefined
          ? held(row, 'ADAPTER_UNAVAILABLE', reason)
          : await finish(row.reviewId, row.taskId,
            fail(new MyWorkError('ADAPTER_UNAVAILABLE', reason), metaOf(row.reviewId, 'resume')), actor))
      } finally {
        inFlight.delete(row.reviewId)
      }
    }
    return Object.freeze(records)
  }

  /**
   * One recorded sweep answer for one failed row.
   *
   * The record is what the surface shows of the sweep: `outcome` says what the runner
   * did (an escalation, a catch-up ruling, or a refusal to act), `escalation` says
   * which of the four sweep answers it was, and `reason` is the sentence an operator
   * reads. Recording is the point — "nothing happened" and "the pass did not run"
   * must not read the same (§16.2, R-77).
   */
  function sweepRecord(
    row: ReviewRunRow,
    entry: Omit<ReviewRunRecord, 'at' | 'reviewId' | 'taskId'>,
  ): ReviewRunRecord {
    return record({ reviewId: row.reviewId, taskId: row.taskId, ...entry })
  }

  /**
   * What the sweep must durably record after answering one failed row (T05-D2b review
   * fix P1).
   *
   * `escalated` retires the row: the escalation is complete (or its review line is
   * terminal, so nothing will ever be escalated), and the bounded window must move on.
   * `attempt` keeps the row pending but moves it behind the untouched ones: the queue
   * or the carrier step failed for a cause that may pass, and the next pass retries it
   * without spending the window on it first.
   */
  type SweepAck = 'escalated' | 'attempt'

  /** One recorded sweep answer and the durable acknowledgement it earns. */
  interface SweepStep {
    readonly record: ReviewRunRecord
    readonly ack: SweepAck
  }

  /** Pair one recorded sweep answer with its acknowledgement. */
  function sweepStep(recorded: ReviewRunRecord, ack: SweepAck): SweepStep {
    return Object.freeze({ record: recorded, ack })
  }

  /**
   * Apply one sweep step's durable acknowledgement.
   *
   * The marker is the sweep's memory, not its evidence: if it cannot be written the
   * row is read again and the escalation replay is idempotent (a content-addressed
   * artifact and a deterministic decision), so a throw here must not fail the pass.
   */
  function acknowledge(row: ReviewRunRow, ack: SweepAck): void {
    try {
      if (ack === 'escalated') {
        deps.book.markEscalated(row.reviewId, clock.now())
      } else {
        deps.book.markEscalationAttempt(row.reviewId, clock.now())
      }
    } catch {
      // Deliberately silent: the next pass replays; nothing durable is lost.
    }
  }

  /** The sweep's answer when the deployment composes no escalation carrier. */
  function sweepUnavailable(row: ReviewRunRow): SweepStep {
    return sweepStep(sweepRecord(row, {
      outcome: 'refused',
      code: 'ADAPTER_UNAVAILABLE',
      escalation: 'unavailable',
      reason:
        'the deployment composes no review escalation carrier, so the terminal reviewer failure is not escalated '
        + '(pre-D2b behaviour); the review and the task are left as they are',
    }), 'attempt')
  }

  /** The sweep's answer when a cause that may pass stopped the escalation. */
  function sweepDeferred(
    row: ReviewRunRow,
    refusal: { readonly code: string; readonly reason: string },
  ): SweepStep {
    return sweepStep(sweepRecord(row, {
      outcome: 'refused',
      code: refusal.code,
      escalation: 'deferred',
      reason: `${refusal.reason}; the run stays failed and the next pass tries the escalation again`,
    }), 'attempt')
  }

  /**
   * The approve catch-up edge: an approved review whose run failed.
   *
   * An approval is the one verdict that writes two aggregates — the claim first, the
   * task second — so a crash between the two leaves an approved review beside a task
   * still in `reviewing`. The failed run row is the only durable trace of that pass,
   * so the sweep finishes the hop. It is best effort: a missing grant or checkout is
   * `deferred`, not a failure, because the next pass may find them.
   */
  async function approveCatchUp(row: ReviewRunRow, claim: ReviewClaim): Promise<SweepStep> {
    const launch = deps.launch()
    const declared = deps.reviewer(row.reviewerId, row.blueprintId)
    const target = await resolveReviewTarget(row.attemptId, claim.workspaceId)
    const missing: string[] = []
    if (launch === undefined) missing.push('the review path')
    if (declared === undefined) missing.push(`the declaration of reviewer "${row.reviewerId}"`)
    if (target.kind === 'missing-worktree') missing.push(`the checkout of attempt "${row.attemptId}"`)
    if (target.kind === 'unexpected-worktree') missing.push(`unexpected worktree "${target.path}" on no-worktree attempt "${row.attemptId}"`)
    if (launch === undefined || declared === undefined || target.kind === 'missing-worktree' || target.kind === 'unexpected-worktree') {
      return sweepDeferred(row, {
        code: target.kind === 'unexpected-worktree' ? 'CONTRACT_MISMATCH' : 'ADAPTER_UNAVAILABLE',
        reason: `review "${row.reviewId}" is approved and its failed run's task is not caught up (missing: ${missing.join(', ')})`,
      })
    }
    const worktree = target.kind === 'git'
      ? { worktreeId: row.attemptId, cwd: target.path, baseSha: target.baseSha }
      : undefined
    let answer: Result<ReviewLaunchRecord>
    try {
      answer = await launch.rule({
        reviewId: row.reviewId,
        expectedRevision: claim.revision,
        verdict: 'approve',
        actor: actorOf(row.reviewerId, declared.permissions),
        ...(worktree === undefined ? {} : { worktree }),
        meta: metaOf(row.reviewId, 'approved-catch-up'),
      })
    } catch (error) {
      return sweepDeferred(row, { code: 'ADAPTER_UNAVAILABLE', reason: `the approve catch-up threw: ${describe(error)}` })
    }
    if (!answer.ok) {
      return sweepDeferred(row, {
        code: answer.error.code,
        reason: `the review path refused the approved catch-up: ${answer.error.message}`,
      })
    }
    return sweepStep(sweepRecord(row, {
      outcome: 'ruled',
      reason: `review "${row.reviewId}" was already approved; the failed run's catch-up finished the review line: ${answer.value.reason}`,
    }), 'escalated')
  }

  /**
   * One failed row of the escalation sweep (T05-D2b).
   *
   * The claim is the durable line the decision must follow, never the run row:
   *
   * - already `escalated` — the queue escalation is durable and the carrier did not
   *   finish (a crash between the two halves); a terminal **failure** carries no gate,
   *   so there is no decision, only the attention record, and a replay reaches the
   *   same marker;
   * - `approved` — the failed run is the trace of an interrupted approval, finished by
   *   the catch-up above, never escalated;
   * - `rejected`/`cancelled`/`missing` — a terminal line that is not this failure's to
   *   move: skipped, recorded;
   * - `queued` — the failure happened **before** the claim (the queue refused the
   *   admission): the queue's trusted pre-claim walk takes it for this run's reviewer
   *   and escalates it, so the review is not stranded beside a failed run row;
   * - `claimed`/`reviewing`/`needs-evidence` — the failure arm: the queue walks it to
   *   `reviewing` and escalates it, then the carrier writes the attention record.
   */
  async function sweepOne(row: ReviewRunRow): Promise<SweepStep> {
    const escalation = deps.escalation
    const queue = deps.queue()
    if (queue === undefined) {
      return sweepStep(sweepRecord(row, {
        outcome: 'refused',
        code: 'ADAPTER_UNAVAILABLE',
        escalation: 'skipped',
        reason: 'the review queue is not composed, so the failed run has no review line to escalate',
      }), 'attempt')
    }
    const claim = queue.reviewOf(row.reviewId)
    if (claim === undefined) {
      // The review no longer exists: no later pass can find work here either.
      return sweepStep(sweepRecord(row, {
        outcome: 'refused',
        escalation: 'skipped',
        reason: `review "${row.reviewId}" no longer exists; the failed run has nothing to escalate`,
      }), 'escalated')
    }
    if (claim.state === 'escalated') {
      if (escalation === undefined) return sweepUnavailable(row)
      const raised = await raiseEscalation(
        row,
        claim,
        escalation,
        { reason: 'review-failed', ...(row.code === undefined ? {} : { code: row.code }), detail: failureDetail(row) },
        'escalation-heal',
      )
      if (raised.ok === 'refused') return sweepDeferred(row, raised)
      return sweepStep(sweepRecord(row, {
        outcome: 'escalated',
        escalation: 'raised',
        reason:
          `review "${row.reviewId}" was already escalated for its failed run; the durable attention is recorded now `
          + '(the crash between the queue escalation and the carrier is healed)',
      }), 'escalated')
    }
    if (claim.state === 'approved') return await approveCatchUp(row, claim)
    if (
      claim.state !== 'reviewing'
      && claim.state !== 'claimed'
      && claim.state !== 'needs-evidence'
      && claim.state !== 'queued'
    ) {
      // `rejected`/`cancelled`: the review line is terminal, so no later pass will
      // ever escalate this run. Retiring it keeps the bounded window moving.
      return sweepStep(sweepRecord(row, {
        outcome: 'refused',
        escalation: 'skipped',
        reason: `review "${row.reviewId}" is "${claim.state}"; the failed run of a review that reached a terminal line is no escalation work`,
      }), 'escalated')
    }
    if (escalation === undefined) return sweepUnavailable(row)
    let walked: Result<ReviewEscalationOutcome>
    try {
      // A queued claim reaches the queue's trusted pre-claim walk here (expected
      // reviewer = the failed run's reviewer): a terminal failure before the claim
      // must not leave the review stranded in `queued` with no human told.
      walked = await queue.escalateUnresolvedReview({
        reviewId: row.reviewId,
        expectedRevision: claim.revision,
        reason: 'review-failed',
        detail: failureDetail(row),
        expectedReviewerId: row.reviewerId,
        meta: metaOf(row.reviewId, 'escalate-failure'),
      })
    } catch (error) {
      return sweepDeferred(row, { code: 'ADAPTER_UNAVAILABLE', reason: `the review queue threw while escalating: ${describe(error)}` })
    }
    if (!walked.ok) {
      // A conflict is the queue saying "this review is not yours to move": the sweep
      // records it as skipped rather than retrying a review that will never be this
      // run's, and rotates it so others are not blocked behind it.
      if (walked.error.code === 'TASK_CONFLICT') {
        return sweepStep(sweepRecord(row, {
          outcome: 'refused',
          code: walked.error.code,
          escalation: 'skipped',
          reason: `${walked.error.message}; the failed run does not own this review, so the sweep leaves it alone`,
        }), 'attempt')
      }
      return sweepDeferred(row, { code: walked.error.code, reason: walked.error.message })
    }
    const raised = await raiseEscalation(
      row,
      walked.value.claim,
      escalation,
      { reason: 'review-failed', ...(row.code === undefined ? {} : { code: row.code }), detail: failureDetail(row) },
      'escalate-failure-attention',
    )
    if (raised.ok === 'refused') return sweepDeferred(row, raised)
    return sweepStep(sweepRecord(row, {
      outcome: 'escalated',
      escalation: 'raised',
      reason: `review "${row.reviewId}" ended without a ruleable verdict; task "${row.taskId}" is in "needs-attention" for reason "review-failed" and the durable attention is recorded`,
    }), 'escalated')
  }

  /**
   * The bounded escalation sweep (T05-D2b): what a terminal reviewer failure and the
   * failed/crashed states around it leave for a human.
   *
   * Called at the end of `admit()` and `reconcile()`, so the existing tick, activation
   * and `resumeAdmission` passes become the recovery mechanism for free — no new
   * scheduler kind. Single-flight through the runner's own `inFlight` set.
   *
   * **No starvation (review fix P1).** Every answered row is durably acknowledged
   * before the loop moves on: a completed escalation (or a terminal review line that
   * will never escalate) retires the row via `markEscalated`, so the bounded window
   * always reaches the rows behind it; a failed attempt stamps
   * `markEscalationAttempt`, which rotates that row behind the untouched ones, so a
   * permanently stuck escalation cannot occupy the window on every pass. The
   * acknowledgement is best-effort — a write that fails is replayed idempotently by
   * the next pass.
   */
  async function sweepEscalations(): Promise<readonly ReviewRunRecord[]> {
    let rows: readonly ReviewRunRow[]
    try {
      rows = deps.book.failedPendingEscalation(ESCALATION_SWEEP_LIMIT)
    } catch (error) {
      return Object.freeze([record({
        reviewId: '',
        taskId: '',
        outcome: 'refused',
        code: 'ADAPTER_UNAVAILABLE',
        escalation: 'deferred',
        reason: `the failed runs cannot be read for escalation: ${describe(error)}`,
      })])
    }
    const records: ReviewRunRecord[] = []
    for (const row of rows) {
      if (inFlight.has(row.reviewId)) continue
      inFlight.add(row.reviewId)
      try {
        const step = await sweepOne(row)
        records.push(step.record)
        acknowledge(row, step.ack)
      } catch (error) {
        records.push(record({
          reviewId: row.reviewId,
          taskId: row.taskId,
          outcome: 'failed',
          code: 'FAILED',
          escalation: 'deferred',
          reason: `the escalation of the failed run threw: ${describe(error)}`,
        }))
        acknowledge(row, 'attempt')
      } finally {
        inFlight.delete(row.reviewId)
      }
    }
    return Object.freeze(records)
  }

  return Object.freeze({
    admit: async (admission: SchedulerAdmission) => {
      try {
        const step = await admit(admission)
        // A review admission ends with the bounded sweep (T05-D2b): a run that just
        // settled terminal leaves its durable attention in the same call, not on a
        // later timer — a deployment stopped right here has still told a human.
        if (step !== undefined) await sweepEscalations()
        return step
      } catch (error) {
        return record({ reviewId: String(admission?.reviewId ?? ''), taskId: String(admission?.taskId ?? ''), outcome: 'failed', code: 'FAILED', reason: describe(error) })
      }
    },
    reconcile: async (options?: ReviewRunReconcileOptions) => {
      try {
        const records = await reconcile(options)
        const swept = await sweepEscalations()
        return Object.freeze([...records, ...swept])
      } catch (error) {
        return Object.freeze([record({ reviewId: '', taskId: '', outcome: 'refused', code: 'FAILED', reason: describe(error) })])
      }
    },
    entries: () => Object.freeze([...ring]),
    stats: () => Object.freeze({ ...counters, byCode: Object.freeze(Object.fromEntries(byCode)) }),
  })
}
