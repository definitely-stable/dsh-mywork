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
 * Five facts about the shape are deliberate:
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
 * - **No verdict is not a verdict.** A run that ends without one, or with one the
 *   path cannot execute (`escalate` needs a catalogue reason no reason fits),
 *   settles the row as `failed` and leaves the review where it is.
 * - **No transaction spans I/O.** The book writes its row in short
 *   transactions; the claim, the session, the evidence reads, and the ruling run
 *   between them.
 * @module
 */

import {
  HUMAN_GATES,
  isAttemptRunStateUnknown,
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
import { defineOperationMeta, systemClock } from '@dsh-mywork/core'
import {
  readAttemptWorktree,
  type ReviewActor,
  type ReviewClaim,
  type ReviewProgress,
  type ReviewQueue,
} from '@dsh-mywork/execution'
import type { Migration, MigrationContext, MyWorkStore, SqlRow } from '@dsh-mywork/storage'

import type { AttemptRunSessionBook } from './attempt-run.ts'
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

/** One step of the runner, as the surface records it. */
export interface ReviewRunRecord {
  readonly at: EpochMs
  readonly reviewId: string
  readonly taskId: string
  readonly outcome: ReviewRunOutcome
  readonly code?: string
  readonly reason: string
  readonly verdict?: ReviewRunVerdict['verdict']
}

/** Counters over every step the runner recorded. */
export interface ReviewRunStats {
  readonly ruled: number
  readonly duplicate: number
  readonly refused: number
  readonly failed: number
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
  const counters = { ruled: 0, duplicate: 0, refused: 0, failed: 0 }
  const byCode = new Map<string, number>()
  /** Reviews this process is driving now; a second admission of one is a duplicate. */
  const inFlight = new Set<string>()

  function record(entry: Omit<ReviewRunRecord, 'at'>): ReviewRunRecord {
    const frozen = Object.freeze({ at: clock.now(), ...entry })
    ring.push(frozen)
    if (ring.length > REVIEW_RUN_CAPACITY) ring.shift()
    counters[frozen.outcome] += 1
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
   * Keep a recorded verdict for a later pass. A refusal that can pass — the path
   * is not composed, this controller does not lead, another writer moved the
   * review, an adapter failed — must not discard what the reviewer already
   * decided; the review path resumes from the state the review and task are in.
   */
  function held(row: ReviewRunRow, code: string, reason: string): ReviewRunRecord {
    return record({
      reviewId: row.reviewId, taskId: row.taskId, outcome: 'refused', code,
      ...(row.verdict === undefined ? {} : { verdict: row.verdict.verdict }),
      reason: `${reason}; the verdict is kept and the next pass rules it again`,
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

  /** The checkout of the reviewed attempt. */
  function checkoutOf(attemptId: AttemptId): { readonly path: string; readonly branch: string; readonly baseSha: string } | undefined {
    const store = deps.store()
    if (store === undefined) return undefined
    const worktree = store.transaction(tx => readAttemptWorktree(tx, attemptId))
    return worktree === undefined ? undefined : { path: worktree.path, branch: worktree.branch, baseSha: worktree.baseSha }
  }

  /** Rule the verdict a run recorded, then settle the run. */
  async function rule(row: ReviewRunRow, actor: ReviewActor): Promise<ReviewRunRecord> {
    const verdict = row.verdict
    if (verdict === undefined) return failed(row, 'NO_VERDICT', 'the reviewer ended without a valid verdict')
    if (verdict.verdict === 'escalate') {
      return failed(
        row,
        'ESCALATION_HELD',
        `the reviewer escalated on gate "${verdict.gate ?? ''}", and the review path takes an escalation only with a `
          + 'needs-attention reason of the closed catalogue, none of which says that a reviewer asked a human; the '
          + 'verdict is kept in the run and the review stays in "reviewing"',
      )
    }
    const launch = deps.launch()
    const queue = deps.queue()
    if (launch === undefined || queue === undefined) {
      return held(row, 'ADAPTER_UNAVAILABLE', 'the review path is not composed, so the verdict cannot be ruled now')
    }
    const claim = queue.reviewOf(row.reviewId)
    if (claim === undefined) return failed(row, 'TASK_CONFLICT', `review "${row.reviewId}" no longer exists`)
    const checkout = checkoutOf(row.attemptId)
    if (checkout === undefined) return failed(row, 'NO_WORKTREE', `attempt "${row.attemptId}" holds no worktree row`)
    const worktree = { worktreeId: row.attemptId, cwd: checkout.path, baseSha: checkout.baseSha }
    const meta = metaOf(row.reviewId, `rule:${verdict.verdict}`)
    const findings = verdict.findings.length === 0 ? verdict.summary : `${verdict.summary}\n- ${verdict.findings.join('\n- ')}`
    let answer: Result<ReviewLaunchRecord>
    try {
      if (verdict.verdict === 'approve') {
        answer = await launch.rule({ reviewId: row.reviewId, expectedRevision: claim.revision, verdict: 'approve', actor, worktree, meta })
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
          worktree,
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
    return {
      code: 'ADAPTER_UNAVAILABLE',
      reason: `the run ended "${answer.value.outcome}"${answer.value.reason === undefined ? '' : `: ${answer.value.reason}`}`,
    }
  }

  /**
   * Finish a run whose port answered: rule its verdict, or fail it. A run that
   * never bound its session never prompted the model (the binding precedes the
   * prompt), so it fails with the code of the cause, and a cause that can pass
   * lets a later pass start it again; a bound one that stated nothing is over.
   */
  async function finish(reviewId: ReviewId, taskId: string, how: { readonly code: string; readonly reason: string }, actor: ReviewActor): Promise<ReviewRunRecord> {
    const row = deps.book.read(reviewId)
    if (row === undefined) return record({ reviewId, taskId, outcome: 'failed', code: 'NO_RUN', reason: 'the run row vanished' })
    // A recorded verdict stands on its own: it came from the bound session through
    // the structured tool, and how the session ended afterwards does not change it.
    if (row.state === 'verdict') return await rule(row, actor)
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
    const checkout = checkoutOf(attemptId)
    if (checkout === undefined) return failed(row, 'NO_WORKTREE', `attempt "${attemptId}" holds no worktree row`)
    const evidence = scope.evidence
    if (deps.readHead !== undefined) {
      let head: string
      try {
        head = await deps.readHead(checkout.path)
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
        { title: 'Diff', ref: evidence.diff },
        { title: 'Worker report', ref: evidence.workerReport },
        ...evidence.gates.map((ref, index) => ({ title: `Gate result ${index + 1}`, ref })),
      ],
      read: deps.artifact,
    })
    if (!prompt.ok) return failed(row, prompt.code, prompt.reason)
    let how: { readonly code: string; readonly reason: string }
    try {
      how = howOf(await deps.runs(sessionsOf(reviewId)).run(
        {
          runId: reviewRunId(reviewId),
          attemptId,
          worktree: { path: checkout.path, branch: checkout.branch, baseSha: checkout.baseSha, headSha: evidence.reviewed.headSha },
          frozen: Object.freeze({}),
          scope: Object.freeze({ agentPreset: start.preset, permission: REVIEW_PERMISSION }),
          prompt: prompt.prompt,
        },
        metaOf(reviewId, 'run'),
      ))
    } catch (error) {
      how = { code: 'ADAPTER_UNAVAILABLE', reason: `the reviewer session threw: ${describe(error)}` }
    }
    return await finish(reviewId, row.taskId, how, actor)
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
      return failed({ reviewId, taskId, state: 'starting' }, 'FAILED', `the review run threw: ${describe(error)}`)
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
      try {
        const declared = deps.reviewer(row.reviewerId, row.blueprintId)
        if (declared === undefined) {
          // A failed run stays failed; one under way cannot go on without a grant.
          if (row.state !== 'failed') {
            records.push(failed(row, 'AGENT_UNKNOWN', `reviewer "${row.reviewerId}" is no longer declared, so its grant cannot be stated`))
          }
          continue
        }
        const actor = actorOf(row.reviewerId, declared.permissions)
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
          if (checkoutOf(row.attemptId) === undefined) {
            records.push(failed(row, 'NO_WORKTREE', 'the interrupted reviewer session cannot be adopted: its checkout is gone'))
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
          records.push(await finish(row.reviewId, row.taskId, howOf(answer), actor))
        }
      } catch (error) {
        records.push(failed(row, 'FAILED', `the review run could not be finished: ${describe(error)}`))
      } finally {
        inFlight.delete(row.reviewId)
      }
    }
    return Object.freeze(records)
  }

  return Object.freeze({
    admit: async (admission: SchedulerAdmission) => {
      try {
        return await admit(admission)
      } catch (error) {
        return record({ reviewId: String(admission?.reviewId ?? ''), taskId: String(admission?.taskId ?? ''), outcome: 'failed', code: 'FAILED', reason: describe(error) })
      }
    },
    reconcile: async (options?: ReviewRunReconcileOptions) => {
      try {
        return await reconcile(options)
      } catch (error) {
        return Object.freeze([record({ reviewId: '', taskId: '', outcome: 'refused', code: 'FAILED', reason: describe(error) })])
      }
    },
    entries: () => Object.freeze([...ring]),
    stats: () => Object.freeze({ ...counters, byCode: Object.freeze(Object.fromEntries(byCode)) }),
  })
}
