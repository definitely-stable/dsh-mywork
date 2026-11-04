/**
 * Recording fakes for the ports of one attempt, for the composition-level suite.
 *
 * `tests/worker-flow.test.mjs` exercises the worker over a saga it builds itself.
 * This module exists for the suite that raises the **production composition**
 * (`createMyWorkApplication`) instead, where the same four ports have to be
 * injected through `MyWorkApplicationOptions`. Three differences from that
 * suite's fakes are deliberate:
 *
 * - **One journal, one shape.** Every call appends `{ call, ...detail }` to
 *   {@link AttemptFakes.journal}, so the order the acceptance criterion names
 *   (`claim → worktrees.prepare → context.materialize → runtime.run → settle`) is
 *   read as data. `claim` and `settle` are not port calls, and neither is faked
 *   here: the suite observes them from the controller's own SQLite file, through
 *   the `observeAttempt` hook below.
 * - **The attempt row is read at the moment `prepare` runs.** A `WorktreePort`
 *   that only returned a registration could not distinguish "the saga claimed
 *   first" from "the checkout was prepared first" — both produce the same
 *   registration. The hook is called *inside* `prepare` and its answer is
 *   recorded with the call, which is what makes the order a measurement rather
 *   than an inference.
 * - **The fakes refuse what a real port refuses.** A second `prepare` of one
 *   attempt is `WORKTREE_ALREADY_REGISTERED` (the refusal the worker answers with
 *   `resolve`), and a second `run` of one `runId` is refused the way §36 says a
 *   runtime refuses a duplicate run.
 *
 * Nothing here reaches a model, a git process, or the network: `git.resolveHead`
 * returns a fixed SHA, `runtime.run` returns a canned outcome, and the snapshot
 * `materialize` answers with is a fixture — it is **not** a claim about the real
 * context fabric (`packages/controller/src/attempt-context.ts` owns that).
 * @module
 */

import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Repository root, derived from this file's own location. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * `@dsh-mywork/core` as built: the suite's fakes answer with the same `Result`
 * values a real port answers with, rather than with look-alike objects.
 */
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/lib/index.js')).href)

/** The base commit every fake worktree is cut from; a full 40-hex SHA. */
export const FAKE_BASE_SHA = 'a'.repeat(40)

/** Reading the fake snapshot is timestamped with. */
export const FAKE_SNAPSHOT_AT = 1_000

/**
 * The `ContextSnapshot` one fake `materialize` answers with.
 *
 * Every field of the contract's closed shape is present, and the ones this
 * fixture cannot honestly fill are stated as empty rather than invented: no
 * items were selected, no provenance was read, and the token estimates are zero.
 * The route is the fixture's own (`deepseek/flash`, the policy the fixture
 * blueprint prefers) because a snapshot's route is a recorded decision, not a
 * default.
 * @param request - the attempt the snapshot was asked for.
 */
function fakeSnapshot(request) {
  return Object.freeze({
    revision: 1,
    attemptId: request.attemptId,
    taskId: request.taskId,
    workspaceId: request.workspaceId,
    createdAt: FAKE_SNAPSHOT_AT,
    revisions: Object.freeze({ task: 1, role: 4, blueprint: 17, workflow: 1 }),
    skillRevisions: Object.freeze({}),
    modelRoute: Object.freeze({ provider: 'deepseek', model: 'flash' }),
    modelRouteRole: 'preferred',
    contextWindow: 128_000,
    toolSurface: Object.freeze([]),
    budget: Object.freeze({
      contextWindow: 128_000,
      assembly: 120_000,
      mandatory: 24_000,
      workspaceCanon: 48_000,
      memory: 16_000,
      dependencies: 16_000,
      workingReserve: 4_000,
      safetyReserve: 4_000,
    }),
    items: Object.freeze([]),
    contentHashes: Object.freeze({}),
    tokenEstimates: Object.freeze({
      mandatory: 0,
      workspaceCanon: 0,
      memory: 0,
      dependencies: 0,
      general: 0,
      total: 0,
      workingReserve: 0,
      safetyReserve: 0,
    }),
    dropped: Object.freeze([]),
    provenance: Object.freeze([]),
    fingerprint: `fingerprint-${request.attemptId}`,
  })
}

/**
 * A typed refusal for a port member this fixture deliberately does not exercise.
 * @param member - the port member that was called.
 * @param meta - operation identity to answer under.
 */
function notExercised(member, meta) {
  return core.fail(
    new core.MyWorkError(
      'ADAPTER_UNAVAILABLE',
      `dsh-mywork: the attempt-pipeline fixture does not implement ${member}; a deployment that calls it `
        + 'is asking a question this fake cannot answer',
      { details: { fixture: 'tests/lib/attempt-fakes.mjs', member } },
    ),
    meta,
  )
}

/**
 * Build the four recording fakes one attempt pipeline needs.
 *
 * @param options - fixture knobs.
 * @param options.observeAttempt - called with no arguments while `worktrees.prepare`
 *   and while `runtime.run` run; its answer is recorded as the call's
 *   `attemptRow`. The suite passes a reader of the controller's `attempt` table,
 *   so "the claim wrote the row before the checkout was prepared" is measured at
 *   the one moment it can be.
 * @param options.sessionId - session identity the fake run reports, or `null` for
 *   a runtime that reported none — the shape the composition must read as "no
 *   instance was bound".
 * @param options.outcome - how the fake run ends; `completed` by default.
 * @param options.reason - reason the fake run carries, as a `failed` run does.
 * @param options.report - `'state-unknown'` makes the fake run answer that its end
 *   is unknown (T05-B) instead of one of the three outcomes; `reason` is then the
 *   reason it carries.
 * @param options.materializeFailure - `{ code, message }` the fake context fabric
 *   refuses with instead of answering a snapshot.
 * @param options.worktreeRoot - directory the fake registrations live under; never
 *   created, because nothing in the pipeline touches the filesystem through these
 *   ports.
 * @param options.worktreePathFor - how one registration names its directory:
 *   `request => join(worktreeRoot, request.attemptId)` by default. A suite whose
 *   pin is "the run happens in the directory `attempt_worktree` names" has to pass
 *   its own function, because the default makes the durable row and a directory
 *   re-derived from the attempt id the **same string** — a pin that cannot redden
 *   under the regression it exists to catch (the falsifier's measurement, §7.4 of
 *   the step's design). The knob is additive: every other consumer keeps the
 *   default shape.
 * @returns the ports, the recorded calls, and the requests each port received.
 */
export function createAttemptFakes(options = {}) {
  const observeAttempt = options.observeAttempt ?? (() => undefined)
  const sessionId = options.sessionId === undefined ? 'session-attempt-1' : options.sessionId
  const outcome = options.outcome ?? 'completed'
  const reason = options.reason
  const report = options.report
  const materializeFailure = options.materializeFailure
  const worktreeRoot = options.worktreeRoot ?? join(tmpdir(), 'dsh-mywork-attempt-fakes')
  const worktreePathFor = options.worktreePathFor ?? (request => join(worktreeRoot, request.attemptId))

  /** Every call, in the order the composition made it. */
  const journal = []
  /** One registration per attempt, keyed by attempt id. */
  const registrations = new Map()
  /** One session per run id, exactly as a runtime remembers them. */
  const sessions = new Map()
  const prepareRequests = []
  const resolveRequests = []
  const materializeRequests = []
  const runRequests = []
  const resumeRequests = []
  const statusRequests = []

  /** Append one call to the journal and answer with the frozen record. */
  function note(call, detail = {}) {
    const entry = Object.freeze({ call, at: journal.length, ...detail })
    journal.push(entry)
    return entry
  }

  const worktrees = {
    async prepare(request, meta) {
      prepareRequests.push(request)
      // The reading is taken *before* the registration exists: the question is
      // whether the attempt row was already durable when the checkout was asked
      // for, and a later reading could not tell the two orders apart.
      note('worktrees.prepare', { attemptId: request.attemptId, attemptRow: observeAttempt() })
      if (registrations.has(request.attemptId)) {
        return core.fail(
          new core.MyWorkError(
            'TASK_CONFLICT',
            `dsh-mywork: the worktree of "${request.attemptId}" is already registered`,
            { details: { refusal: 'WORKTREE_ALREADY_REGISTERED', attemptId: request.attemptId } },
          ),
          meta,
        )
      }
      const registration = Object.freeze({
        attemptId: request.attemptId,
        workspaceId: request.workspaceId,
        taskId: request.taskId,
        path: worktreePathFor(request),
        branch: `mywork/${request.taskId}-${request.attemptId}`,
        baseSha: request.baseSha,
      })
      registrations.set(request.attemptId, registration)
      return core.ok(registration, meta)
    },
    async resolve(attemptId, meta) {
      resolveRequests.push(attemptId)
      note('worktrees.resolve', { attemptId })
      const registration = registrations.get(attemptId)
      if (registration === undefined) {
        return core.fail(
          new core.MyWorkError('TASK_CONFLICT', `dsh-mywork: attempt "${attemptId}" has no worktree`, {
            details: { refusal: 'WORKTREE_MISSING', attemptId },
          }),
          meta,
        )
      }
      return core.ok(registration, meta)
    },
    async cleanup(attemptId, meta) {
      note('worktrees.cleanup', { attemptId })
      return notExercised('worktrees.cleanup', meta)
    },
    async list(workspaceId, meta) {
      note('worktrees.list', { workspaceId })
      return notExercised('worktrees.list', meta)
    },
  }

  const git = {
    async resolveHead(cwd, meta) {
      note('git.resolveHead', { cwd })
      return core.ok(FAKE_BASE_SHA, meta)
    },
    async diffHash(cwd, baseSha, headSha, meta) {
      note('git.diffHash', { cwd, baseSha, headSha })
      return notExercised('git.diffHash', meta)
    },
    async isClean(cwd, meta) {
      note('git.isClean', { cwd })
      return notExercised('git.isClean', meta)
    },
    async commit(request, meta) {
      note('git.commit', { cwd: request.cwd })
      return notExercised('git.commit', meta)
    },
    async land(request, meta) {
      note('git.land', { cwd: request.cwd })
      return notExercised('git.land', meta)
    },
    async abortLanding(cwd, meta) {
      note('git.abortLanding', { cwd })
      return notExercised('git.abortLanding', meta)
    },
  }

  const context = {
    async materialize(request, meta) {
      materializeRequests.push(request)
      note('context.materialize', {
        attemptId: request.attemptId,
        worktreePath: request.worktreePath,
        taskId: request.taskId,
        workspaceId: request.workspaceId,
      })
      if (materializeFailure !== undefined) {
        // The refusal a fabric answers with when it cannot produce a snapshot: a
        // typed failure, never an invented one (`context.ts`, §21.7).
        return core.fail(
          new core.MyWorkError(materializeFailure.code, materializeFailure.message, {
            details: { fixture: 'tests/lib/attempt-fakes.mjs', refusal: 'materialization-failed' },
          }),
          meta,
        )
      }
      return core.ok(fakeSnapshot(request), meta)
    },
  }

  const run = {
    async run(request, meta) {
      runRequests.push(request)
      // The same reading `prepare` takes, at the other end of the pipeline: the
      // attempt must still be `leased` here — the settlement is the worker's step
      // *after* the run answered, so a row already terminal at this point would
      // mean the attempt was settled before anything ran.
      note('runtime.run', { attemptId: request.attemptId, runId: request.runId, attemptRow: observeAttempt() })
      if (sessions.has(request.runId)) {
        return core.fail(
          new core.MyWorkError('TASK_CONFLICT', `dsh-mywork: run "${request.runId}" was already started`, {
            details: { runId: request.runId, reason: 'run-already-started' },
          }),
          meta,
        )
      }
      sessions.set(request.runId, sessionId)
      if (report === 'state-unknown') {
        return core.ok(
          Object.freeze({
            runId: request.runId,
            attemptId: request.attemptId,
            report,
            ...(sessionId === null ? {} : { sessionId }),
            artifactRefs: Object.freeze([]),
            reason: reason ?? 'the fake run stopped without a turn end',
          }),
          meta,
        )
      }
      return core.ok(
        Object.freeze({
          runId: request.runId,
          attemptId: request.attemptId,
          outcome,
          // A run that reported no session carries no `sessionId` key at all: the
          // contract makes the field optional, and the composition's rule for
          // `agent.idle` is about whether a session was *reported*, not about a
          // key holding `undefined`.
          ...(sessionId === null ? {} : { sessionId }),
          artifactRefs: Object.freeze([]),
          ...(reason === undefined ? {} : { reason }),
        }),
        meta,
      )
    },
    async resume(request, meta) {
      resumeRequests.push(request)
      note('runtime.resume', { attemptId: request.attemptId, runId: request.runId })
      if (sessionId === null || sessions.get(request.runId) !== request.sessionId) {
        return core.fail(
          new core.MyWorkError('SESSION_NOT_FOUND', `dsh-mywork: no session "${request.sessionId}"`, {
            details: { runId: request.runId, sessionId: request.sessionId },
          }),
          meta,
        )
      }
      return core.ok(
        Object.freeze({
          runId: request.runId,
          attemptId: request.attemptId,
          outcome,
          sessionId: request.sessionId,
          artifactRefs: Object.freeze([]),
          ...(reason === undefined ? {} : { reason }),
        }),
        meta,
      )
    },
    async status(runId, meta) {
      statusRequests.push(runId)
      note('runtime.status', { runId })
      // `sessions.has` rather than a value check: `null` is a recorded fact ("this
      // run reported no session"), not a missing entry.
      const known = sessions.has(runId) ? sessions.get(runId) : undefined
      return core.ok(
        Object.freeze({
          runId,
          running: false,
          ...(known === undefined || known === null ? {} : { sessionId: known }),
        }),
        meta,
      )
    },
  }

  return Object.freeze({
    journal,
    prepareRequests,
    resolveRequests,
    materializeRequests,
    runRequests,
    resumeRequests,
    statusRequests,
    registrations,
    sessions,
    worktrees: Object.freeze(worktrees),
    git: Object.freeze(git),
    context: Object.freeze(context),
    run: Object.freeze(run),
    /** The call names in order, which is the sequence the criterion names. */
    names: () => journal.map(entry => entry.call),
    /** How many times one port member was called. */
    count: call => journal.filter(entry => entry.call === call).length,
  })
}
