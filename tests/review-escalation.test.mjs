/**
 * T05-D2b: a failed or escalated reviewer run becomes durable attention and, for a
 * reviewer's own `escalate` verdict, a durable human decision.
 *
 * The design note is `.work/plan-v0.3/evidence/stage5-t05d2b-design-2026-11-05.md`;
 * each group of tests below is one line of its acceptance list (items 1–6, the
 * composed chain is `tests/review-pipeline-composed.test.mjs`):
 *
 * 1. a terminal reviewer failure → `review_run=failed`, review `escalated`, task
 *    `needs-attention` with `review-failed`, exactly one attention artifact + audit,
 *    **no** decision; a second sweep adds nothing;
 * 2. an `escalate` verdict → review `escalated`, task `needs-attention` with
 *    `review-escalated`, exactly one attention record and one pending decision with
 *    the reviewer's gate, choices `proceed|rework`, bindings task/attempt/head; a
 *    replay adds nothing;
 * 3. a retryable failure (`ADAPTER_UNAVAILABLE`, unbound session) is reopened, not
 *    escalated;
 * 4. crash healing: `failed`+`reviewing` → sweep escalates; claim `escalated`+no
 *    carrier → sweep raises; both replay without duplicates; a non-leader carrier
 *    writes nothing (`LEASE_LOST`) and the next leader pass completes it;
 * 5. an already approved review with a failed run is not escalated (approve
 *    catch-up), never `TASK_CONFLICT`-wedged;
 * 6. negative control: without the carrier the terminal failure keeps the pre-D2b
 *    behaviour and the sweep records `unavailable`.
 *
 * It also pins the pieces the items rest on: the queue's ownership guard, the review
 * book's `failedPendingEscalation` read, the durable escalation acknowledgement and
 * fair rotation that keep the bounded sweep from starving a 17th+ failure (the
 * deep-review P1 fix), the deterministic identities of the carrier (all ≤64
 * characters, R-84), and recovery of an unknown/interrupted run in its original
 * bound session before any terminal failure is declared.
 *
 * Every test uses **real SQLite**, the **real review queue**, the **real review
 * path** and the **real decision store**; only the model run port and the task graph
 * are fakes, because those are the session and adapter boundaries. The base layers
 * and the review/decision tables are opened through the allocator with the same
 * allocated versions the composition root numbers them under; T05-D2b adds one
 * migration (the escalation acknowledgement columns) and one catalogue pair, and its
 * tests pin both.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { contracts, evidence, execution, lease, planner, storage } from './lib/fixtures.mjs'
import { controller, manualClock, memoryGraph, tempDir } from './lib/board-state.mjs'

/**
 * Open the database the review escalation writes through: the canonical base layers
 * plus the allocated migrations this slice and its neighbours need (attempt worktree,
 * review claim, durable human decision, the review-run book and its escalation
 * acknowledgement), numbered by the allocator exactly as the composition root
 * numbers them.
 *
 * Deliberately not the whole `myworkDatabaseMigrations` list: T08 adds its own
 * allocated schemas in the same tree while this suite runs, and a review-escalation
 * test must not depend on the execution of an unrelated in-flight migration. The base
 * layers and the review/decision tables are the whole dependency set of this slice.
 */
async function openEscalationState() {
  const dir = tempDir()
  const baseMigrations = storage.canonicalMigrations([
    storage.MYWORK_MIGRATIONS,
    evidence.EVIDENCE_MIGRATIONS,
    lease.LEASE_MIGRATIONS,
    planner.PLAN_MUTATION_MIGRATIONS,
    execution.CLAIM_SAGA_MIGRATIONS,
  ])
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  let numbers
  try {
    const allocator = controller.createMigrationAllocator(book)
    numbers = [
      'attempt-worktree',
      execution.REVIEW_CLAIM_ALLOCATION_KEY,
      controller.HUMAN_DECISION_ALLOCATION_KEY,
      controller.REVIEW_RUN_ALLOCATION_KEY,
      controller.REVIEW_RUN_ESCALATION_ALLOCATION_KEY,
    ].map(key => allocator.allocate({ key }))
  } finally {
    book.close()
  }
  const migrations = storage.canonicalMigrations([
    baseMigrations,
    [
      execution.createAttemptWorktreeMigration(numbers[0]),
      execution.createReviewClaimMigration({ version: numbers[1] }),
      controller.createHumanDecisionMigration(numbers[2]),
      controller.createReviewRunMigration(numbers[3]),
      controller.createReviewRunEscalationMigration(numbers[4]),
    ],
  ])
  const store = await storage.openStore({ path: join(dir, 'controller.sqlite'), migrations })
  return {
    store,
    migrations,
    close() {
      store.close()
    },
  }
}

const WORKSPACE = 'W-1'
const TASK = 'T-1'
const ATTEMPT = 'A-1'
const WORKER = 'Neo-1'
const REVIEWER = 'Neo-2'
const HEAD = 'c'.repeat(40)
const DIFF = 'd'.repeat(64)
const BASE = 'b'.repeat(40)
const OWNER = Object.freeze({ kind: 'owner', id: 'owner-1' })

/** Operation identity of one fixture call. */
const meta = (operationId = 'op-1') => ({ operationId, correlationId: 'corr-escalation' })

// ---------------------------------------------------------------- fixtures

/** The attempt under review: settled and with its checkout row. */
function insertAttempt(store, now) {
  store.transaction(tx => {
    execution.insertAttempt(tx, {
      id: ATTEMPT,
      taskId: TASK,
      workspaceId: WORKSPACE,
      agentId: WORKER,
      state: 'running',
      revision: 1,
      fence: execution.allocateFence(tx, TASK, now),
      controllerEpoch: 3,
      leaseExpiresAt: now + 60_000,
      operationId: `op-${ATTEMPT}`,
      createdAt: now,
    })
    execution.settleAttempt(tx, ATTEMPT, 'running', 'completed', now + 1)
    execution.insertAttemptWorktree(tx, {
      attemptId: ATTEMPT,
      path: `C:/tmp/dsh-mywork-review-escalation/${ATTEMPT}`,
      branch: `mywork/${ATTEMPT}`,
      baseSha: BASE,
      createdAt: now,
    })
  })
}

/** Store one artifact and answer with its reference. */
function put(store, request, now) {
  return store.transaction(tx => evidence.putArtifact(tx, request, now).ref)
}

/** The artifact references one review's evidence package is built from. */
function evidenceRefs(store, now) {
  const common = { workspaceId: WORKSPACE, correlationId: 'corr-escalation', taskId: TASK, attemptId: ATTEMPT }
  const text = value => new TextEncoder().encode(value)
  return {
    diff: put(store, { ...common, artifactId: 'diff-1', kind: 'diff', contentType: 'text/x-diff', bytes: text('--- a\n+++ b\n') }, now),
    workerReport: put(store, { ...common, artifactId: 'worker-report-1', kind: 'worker-report', contentType: 'application/json', bytes: text('{"summary":"done"}') }, now),
    contextSnapshot: put(store, { ...common, artifactId: 'context-snapshot-1', kind: 'context-snapshot', contentType: 'application/json', bytes: text('{"revision":1}') }, now),
  }
}

/** Record one passing `gate-result` for the attempt (§19, E-17). */
function recordGatePass(store, now) {
  const common = { workspaceId: WORKSPACE, correlationId: 'corr-escalation', taskId: TASK, attemptId: ATTEMPT }
  const text = value => new TextEncoder().encode(value)
  return store.transaction(tx => {
    const log = evidence.putArtifact(
      tx,
      { ...common, artifactId: `gate-log-${ATTEMPT}`, kind: 'build-log', contentType: 'text/plain', bytes: text('gate output') },
      now,
    ).ref
    const result = { id: 'unit', headSha: HEAD, exitCode: 0, verdict: 'pass', artifactRef: { artifactId: log.artifactId, hash: log.hash } }
    return evidence.putArtifact(
      tx,
      { ...common, artifactId: `gate-result-${ATTEMPT}`, kind: 'gate-result', contentType: 'application/json', bytes: text(JSON.stringify(result)) },
      now,
    ).ref
  })
}

/** A deterministic `GitPort` whose head and diff hash the approval re-reads. */
function fakeGit() {
  return {
    resolveHead: async (_cwd, callMeta) => ({ ok: true, value: HEAD, meta: callMeta ?? meta() }),
    diffHash: async (_cwd, _base, _head, callMeta) => ({ ok: true, value: DIFF, meta: callMeta ?? meta() }),
    isClean: async (_cwd, callMeta) => ({ ok: true, value: true, meta: callMeta ?? meta() }),
    commit: async (_request, callMeta) => ({ ok: true, value: HEAD, meta: callMeta ?? meta() }),
    land: async (_request, callMeta) => ({ ok: true, value: { headSha: HEAD, conflicted: false, conflictedPaths: [] }, meta: callMeta ?? meta() }),
    abortLanding: async (_cwd, callMeta) => ({ ok: true, value: HEAD, meta: callMeta ?? meta() }),
  }
}

/** A reviewer grant every independence and read-only check accepts. */
const REVIEWER_ACTOR = Object.freeze({
  kind: 'agent',
  grant: Object.freeze({ agentId: REVIEWER, permissions: Object.freeze(['workspace.read', 'git.read']) }),
})

/**
 * The whole deployment under test: the canonical database, an in-memory graph with
 * the one task, the real review queue/review path/book/decision store, and a queued
 * review of the settled attempt.
 */
async function harness() {
  const state = await openEscalationState()
  const clock = manualClock(10_000)
  const graph = memoryGraph([
    { id: TASK, workspaceId: WORKSPACE, title: 'Task 1', description: 'Do the work', state: 'awaiting-review', revision: 1, dependsOn: [] },
  ])
  const migration = state.migrations.find(entry => entry.name === execution.REVIEW_CLAIM_SCHEMA_NAME)
  assert.ok(migration !== undefined, 'the canonical schema carries the review-claim migration')
  const git = fakeGit()
  const queue = execution.createReviewQueue({ store: state.store, graph, clock, migration, git })
  insertAttempt(state.store, clock.now())
  const refs = evidenceRefs(state.store, clock.now())
  const gate = recordGatePass(state.store, clock.now())
  const requested = await queue.requestReview({
    attemptId: ATTEMPT,
    evidence: {
      reviewed: { headSha: HEAD, diffHash: DIFF },
      diff: refs.diff,
      gates: [gate],
      workerReport: refs.workerReport,
      contextSnapshot: refs.contextSnapshot,
    },
    meta: meta('request-review'),
  })
  assert.equal(requested.ok, true, requested.ok ? '' : requested.error.message)
  const reviewId = requested.value.claim.reviewId
  const decisions = controller.createHumanDecisionStore({ store: state.store, clock, currentEpoch: () => 3 })
  const launch = controller.createReviewLaunch({
    store: () => state.store,
    graph,
    queue: () => queue,
    evidence: () => undefined,
    clock,
  })
  const book = controller.createReviewRunBook(() => state.store, clock)
  return {
    state,
    clock,
    graph,
    queue,
    git,
    refs,
    gate,
    reviewId,
    decisions,
    launch,
    book,
    epoch: { value: 3 },
    /** Read one artifact's bytes the way the runner's prompt renderer does. */
    artifact: ref => {
      const found = state.store.read(reader => evidence.findArtifact(reader, ref.artifactId))
      if (found === undefined) throw new Error(`no artifact ${ref.artifactId}`)
      return found.bytes
    },
    /** Every `task.modified` audit row of the workspace. */
    attentionAudits: () => state.store.read(reader => evidence.readAuditLog(reader, { workspaceId: WORKSPACE, type: 'task.modified' })),
    /** Await one task's graph state. */
    taskState: async () => (await graph.get(TASK)).state,
    close() {
      state.close()
    },
  }
}

/** The escalation facts a review failure raises. */
function failureFacts(h, overrides = {}) {
  return {
    reviewId: h.reviewId,
    taskId: TASK,
    attemptId: ATTEMPT,
    workspaceId: WORKSPACE,
    headSha: HEAD,
    reason: 'review-failed',
    code: 'NO_VERDICT',
    detail: 'the reviewer run ended without a verdict',
    at: h.clock.now(),
    ...overrides,
  }
}

/** The escalation facts a reviewer's `escalate` verdict raises. */
function verdictFacts(h, overrides = {}) {
  return {
    reviewId: h.reviewId,
    taskId: TASK,
    attemptId: ATTEMPT,
    workspaceId: WORKSPACE,
    headSha: HEAD,
    reason: 'review-escalated',
    gate: 'schema-migration',
    detail: 'the reviewer escalated on the schema-migration gate',
    at: h.clock.now(),
    ...overrides,
  }
}

/** The real carrier over the workspace the test builds. */
function carrierOver(h, overrides = {}) {
  return controller.createReviewEscalation({
    store: overrides.store ?? (() => h.state.store),
    clock: h.clock,
    ...(overrides.epoch === false ? {} : { currentEpoch: overrides.epoch ?? (() => h.epoch.value) }),
    ...(overrides.deadlineMs === undefined ? {} : { deadlineMs: overrides.deadlineMs }),
  })
}

/**
 * A model run port for the reviewer: binds the session, lets `behave` act, answers
 * with `outcome` — or with a `state-unknown` report when `unknown` is set, the answer
 * a runtime gives when no turn end of this run says how it ended.
 */
function fakeRuns({ behave, outcome = 'completed', beforeRegister, unknown = false } = {}) {
  const calls = []
  return {
    calls,
    port: sessions => ({
      async run(request, meta) {
        calls.push(['run', request])
        await beforeRegister?.(request)
        const sessionId = 'S-1'
        await sessions.register(sessionId, request.attemptId)
        await behave?.(sessionId)
        if (unknown) {
          return {
            ok: true,
            value: {
              runId: request.runId,
              attemptId: request.attemptId,
              report: 'state-unknown',
              sessionId,
              artifactRefs: [],
              reason: 'no turn end of this run says how it ended',
            },
            meta,
          }
        }
        return { ok: true, value: { runId: request.runId, attemptId: request.attemptId, outcome, sessionId, artifactRefs: [] }, meta }
      },
      async resume() {
        throw new Error('nothing to adopt in this test')
      },
    }),
  }
}

/** One review admission for the fixture's review. */
const ADMISSION = Object.freeze({
  kind: 'review',
  reviewId: 'R-replaced-by-the-harness',
  taskId: TASK,
  workspaceId: WORKSPACE,
  agentId: REVIEWER,
  blueprintId: 'bp-review',
  roleId: 'reviewer',
  pool: 'reviewers',
  rank: {},
  budgetScopes: [],
})

/** The runner over the harness, with the real carrier unless one is named. */
function runnerOver(h, overrides = {}) {
  const runs = overrides.runs ?? fakeRuns()
  const runner = controller.createReviewRunner({
    store: () => h.state.store,
    queue: () => h.queue,
    launch: () => overrides.launch ?? h.launch,
    ...(overrides.noCarrier === true ? {} : { escalation: overrides.carrier ?? carrierOver(h) }),
    book: h.book,
    runs: runs.port,
    requests: { registerReview: () => {} },
    reviewer: overrides.reviewer ?? ((agentId, blueprintId) =>
      agentId === REVIEWER && blueprintId === 'bp-review' ? { permissions: ['workspace.read', 'git.read'], preset: 'reviewer' } : undefined),
    artifact: h.artifact,
    task: async () => ({ title: 'Task 1', description: 'Do the work' }),
    controllerEpoch: () => 3,
    leaseMs: 60_000,
    clock: h.clock,
  })
  return { runner, runs }
}

/** The admission of this harness's review. */
function admissionOf(h) {
  return { ...ADMISSION, reviewId: h.reviewId }
}

// ------------------------------------------------------- exports / identities

test('T05-D2b: the catalogue appends two reasons and the carrier exports its closed vocabulary', () => {
  assert.ok(contracts.NEEDS_ATTENTION_REASONS.includes('review-failed'))
  assert.ok(contracts.NEEDS_ATTENTION_REASONS.includes('review-escalated'))
  // Appended, never inserted: a stored card names a reason by value. T08 appends
  // its own `decision-delivery-unknown` after these two, so the pair is read as
  // the penultimate and antepenultimate values rather than the tail — the
  // contract this test pins is "the two T05-D2b reasons are the last of that
  // slice's append and keep their relative order", not "nothing may ever follow".
  assert.deepEqual([...contracts.NEEDS_ATTENTION_REASONS].slice(-3, -1), ['review-failed', 'review-escalated'])

  assert.equal(controller.REVIEW_ATTENTION_SCHEMA, 'mywork.review-attention/v1')
  assert.equal(controller.DEFAULT_REVIEW_ESCALATION_DEADLINE_MS, 24 * 60 * 60 * 1000)
  assert.deepEqual([...controller.REVIEW_ESCALATION_CHOICES], ['proceed', 'rework'])
  assert.deepEqual([...controller.REVIEW_ESCALATION_REASON_REQUIRED], ['rework'])
  assert.equal(typeof controller.createReviewEscalation, 'function')
  assert.equal(typeof controller.reviewAttentionArtifactId, 'function')
  assert.equal(typeof controller.reviewEscalationDecisionId, 'function')

  // Deterministic content-addressed identities, all inside the 64-char budget (R-84).
  const reviewId = 'R-7f3a1c2e-0000-4000-8000-000000000001'
  for (const id of [
    controller.reviewAttentionArtifactId(reviewId, 'review-failed'),
    controller.reviewAttentionAuditId(reviewId, 'review-failed'),
    controller.reviewEscalationDecisionId(reviewId),
    controller.reviewEscalationOperationId(reviewId),
  ]) {
    assert.ok(id.length <= 64, `${id} fits the id budget`)
  }
  assert.match(controller.reviewAttentionArtifactId(reviewId, 'review-failed'), /^review-attention-[0-9a-f]{32}$/)
  assert.match(controller.reviewAttentionAuditId(reviewId, 'review-failed'), /^audit-review-attention-[0-9a-f]{32}$/)
  assert.match(controller.reviewEscalationDecisionId(reviewId), /^review-gate-[0-9a-f]{32}$/)
  assert.match(controller.reviewEscalationOperationId(reviewId), /^review-escalate-[0-9a-f]{32}$/)
  assert.equal(controller.reviewEscalationDecisionId(reviewId), controller.reviewEscalationDecisionId(reviewId), 'deterministic')
  assert.notEqual(controller.reviewAttentionArtifactId(reviewId, 'review-failed'), controller.reviewAttentionArtifactId(reviewId, 'review-escalated'), 'the reason is part of the identity')
  assert.notEqual(controller.reviewAttentionArtifactId(reviewId, 'review-failed'), controller.reviewAttentionAuditId(reviewId, 'review-failed'))
  assert.notEqual(controller.reviewEscalationDecisionId(reviewId), controller.reviewAttentionArtifactId(reviewId, 'review-escalated'))
})

// ------------------------------------------------------- the carrier (items 1-2)

test('T05-D2b: a review-failed raise writes one attention artifact+audit and no decision, and a replay adds nothing', async () => {
  const h = await harness()
  try {
    const carrier = carrierOver(h)
    const facts = failureFacts(h)
    const raised = await carrier.raise(facts, meta('raise-failed'))
    assert.equal(raised.ok, true, raised.ok ? '' : raised.error.message)
    const marker = raised.value.attentionId
    assert.equal(marker, controller.reviewAttentionArtifactId(h.reviewId, 'review-failed'))
    assert.equal(raised.value.decisionId, undefined, 'a failure has no §28 gate, so no decision is invented')

    const auditId = controller.reviewAttentionAuditId(h.reviewId, 'review-failed')
    const audits = h.attentionAudits().filter(entry => entry.auditId === auditId)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].type, 'task.modified')
    assert.equal(audits[0].reviewId, h.reviewId)
    assert.equal(audits[0].taskId, TASK)
    assert.equal(audits[0].attemptId, ATTEMPT)
    assert.equal(audits[0].artifactId, marker)
    assert.equal(audits[0].correlationId, 'corr-escalation')

    const artifact = h.state.store.read(reader => evidence.findArtifact(reader, marker))
    assert.equal(artifact.metadata.kind, 'gate-decision')
    const document = JSON.parse(new TextDecoder().decode(artifact.bytes))
    assert.equal(document.schema, controller.REVIEW_ATTENTION_SCHEMA)
    assert.equal(document.reason, 'review-failed')
    assert.equal(document.gate, undefined, 'a failure names no gate')
    assert.equal(document.code, 'NO_VERDICT')
    assert.equal(document.detail, facts.detail)
    assert.equal(document.operationId, 'raise-failed')

    // A retry arrives at another instant; the marker and the durable record do not move.
    h.clock.advance(60_000)
    const replay = await carrier.raise({ ...facts, at: h.clock.now() }, meta('raise-failed'))
    assert.equal(replay.ok, true, replay.ok ? '' : replay.error.message)
    assert.equal(replay.value.attentionId, marker)
    assert.equal(h.attentionAudits().filter(entry => entry.auditId === auditId).length, 1)
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0)
  } finally {
    h.close()
  }
})

test('T05-D2b: a review-escalated raise files exactly one pending decision with the reviewer gate and the reviewed head', async () => {
  const h = await harness()
  try {
    const carrier = carrierOver(h)
    const facts = verdictFacts(h)
    const raised = await carrier.raise(facts, meta('raise-escalated'))
    assert.equal(raised.ok, true, raised.ok ? '' : raised.error.message)
    const decisionId = controller.reviewEscalationDecisionId(h.reviewId)
    assert.equal(raised.value.decisionId, decisionId)

    const pending = h.decisions.pendingDecisions({ workspaceId: WORKSPACE })
    assert.equal(pending.length, 1)
    const decision = pending[0]
    assert.equal(decision.decisionId, decisionId)
    assert.equal(decision.gate, 'schema-migration', 'the reviewer’s own §28 gate, not an invented one')
    assert.deepEqual([...decision.choices], ['proceed', 'rework'])
    assert.deepEqual([...decision.reasonRequired], ['rework'])
    assert.equal(decision.state, 'pending')
    assert.equal(decision.bindings.taskId, TASK)
    assert.equal(decision.bindings.attemptId, ATTEMPT)
    assert.equal(decision.bindings.headSha, HEAD, 'bound to the reviewed head from the evidence package')
    assert.equal(decision.deadlineAt, facts.at + controller.DEFAULT_REVIEW_ESCALATION_DEADLINE_MS)
    assert.equal(decision.requestOperationId, controller.reviewEscalationOperationId(h.reviewId))
    assert.match(decision.question, /schema-migration/)

    // One review, one question: a replay returns the same decision and files none.
    h.clock.advance(60_000)
    const replay = await carrier.raise({ ...facts, at: h.clock.now() }, meta('raise-escalated'))
    assert.equal(replay.ok, true, replay.ok ? '' : replay.error.message)
    assert.equal(replay.value.decisionId, decisionId)
    assert.equal(h.decisions.pendingDecisions({ workspaceId: WORKSPACE }).length, 1)

    // Read-before-write: a decision already filed (e.g. by a crashed attempt whose
    // reply was lost) is returned, never asked twice.
    const again = await carrier.raise({ ...facts, at: h.clock.now() }, meta('raise-escalated-2'))
    assert.equal(again.ok, true, again.ok ? '' : again.error.message)
    assert.equal(h.decisions.pendingDecisions({ workspaceId: WORKSPACE }).length, 1)
  } finally {
    h.close()
  }
})

test('T05-D2b: the carrier refuses malformed facts and is fenced by the controller lease', async () => {
  const h = await harness()
  try {
    const carrier = carrierOver(h)
    const noGate = await carrier.raise(verdictFacts(h, { gate: undefined }), meta('bad-gate'))
    assert.equal(noGate.ok, false)
    assert.equal(noGate.error.code, 'CONTRACT_MISMATCH')
    const failureWithGate = await carrier.raise(failureFacts(h, { gate: 'release' }), meta('bad-failure-gate'))
    assert.equal(failureWithGate.ok, false)
    assert.equal(failureWithGate.error.code, 'CONTRACT_MISMATCH')
    const unknownReason = await carrier.raise(failureFacts(h, { reason: 'not-a-reason' }), meta('bad-reason'))
    assert.equal(unknownReason.ok, false)
    assert.equal(unknownReason.error.code, 'CONTRACT_MISMATCH')
    // Nothing was written by any refusal.
    assert.equal(h.attentionAudits().length, 0)
    assert.equal(h.decisions.pendingDecisions({ workspaceId: WORKSPACE }).length, 0)

    // A deployment that states its epoch and has no lease writes nothing.
    h.epoch.value = undefined
    const fenced = await carrierOver(h).raise(failureFacts(h), meta('fenced'))
    assert.equal(fenced.ok, false)
    assert.equal(fenced.error.code, 'LEASE_LOST')
    assert.equal(fenced.error.details.reason, 'lease-lost')
    assert.equal(h.attentionAudits().length, 0)

    // The writer holds the lease again: the same raise goes through.
    h.epoch.value = 4
    const raised = await carrierOver(h).raise(failureFacts(h), meta('fenced'))
    assert.equal(raised.ok, true, raised.ok ? '' : raised.error.message)
    assert.equal(h.attentionAudits().length, 1)

    // A closed store is `ADAPTER_UNAVAILABLE`, never a silent success.
    const closed = await carrierOver(h, { store: () => undefined, epoch: false }).raise(failureFacts(h), meta('closed'))
    assert.equal(closed.ok, false)
    assert.equal(closed.error.code, 'ADAPTER_UNAVAILABLE')
  } finally {
    h.close()
  }
})

// ------------------------------------------------------------ the queue method

test('T05-D2b: escalateUnresolvedReview walks a claimed review under way, moves the task and records gate-less attention', async () => {
  const h = await harness()
  try {
    const claimed = h.queue.claimReview({ reviewId: h.reviewId, expectedRevision: 1, actor: REVIEWER_ACTOR, meta: meta('claim') })
    assert.equal(claimed.ok, true, claimed.ok ? '' : claimed.error.message)
    assert.equal(claimed.value.claim.state, 'claimed')

    const escalated = await h.queue.escalateUnresolvedReview({
      reviewId: h.reviewId,
      expectedRevision: claimed.value.claim.revision,
      reason: 'review-failed',
      detail: 'the reviewer run died',
      expectedReviewerId: REVIEWER,
      meta: meta('escalate-unresolved'),
    })
    assert.equal(escalated.ok, true, escalated.ok ? '' : escalated.error.message)
    assert.equal(escalated.value.claim.state, 'escalated')
    assert.equal(escalated.value.attention.reason, 'review-failed')
    assert.equal(escalated.value.attention.gate, undefined, 'a failure names no §28 gate')
    assert.equal(await h.taskState(), 'needs-attention')
    const row = h.state.store.transaction(tx => tx.get('SELECT state, escalation FROM review_claim WHERE review_id = ?', h.reviewId))
    assert.equal(row.state, 'escalated')
    assert.equal(JSON.parse(row.escalation).reason, 'review-failed')

    // Already escalated: the machine's terminal state refuses a second escalation.
    const again = await h.queue.escalateUnresolvedReview({
      reviewId: h.reviewId,
      expectedRevision: escalated.value.claim.revision,
      reason: 'review-failed',
      detail: 'again',
      expectedReviewerId: REVIEWER,
      meta: meta('escalate-unresolved-again'),
    })
    assert.equal(again.ok, false)
    assert.equal(again.error.code, 'TASK_CONFLICT')
  } finally {
    h.close()
  }
})

test('T05-D2b: escalateUnresolvedReview walks needs-evidence, escalates a queued review trustedly, and refuses foreign claims', async () => {
  // needs-evidence → reviewing → escalated.
  const h = await harness()
  try {
    const claimed = h.queue.claimReview({ reviewId: h.reviewId, expectedRevision: 1, actor: REVIEWER_ACTOR, meta: meta('claim') })
    const began = h.queue.beginReviewing({ reviewId: h.reviewId, expectedRevision: claimed.value.claim.revision, meta: meta('begin') })
    assert.equal(began.ok, true, began.ok ? '' : began.error.message)
    const more = h.queue.requestMoreEvidence({
      reviewId: h.reviewId,
      expectedRevision: began.value.claim.revision,
      findings: { summary: 'the diff is truncated' },
      meta: meta('more-evidence'),
    })
    assert.equal(more.ok, true, more.ok ? '' : more.error.message)
    assert.equal(more.value.claim.state, 'needs-evidence')
    const escalated = await h.queue.escalateUnresolvedReview({
      reviewId: h.reviewId,
      expectedRevision: more.value.claim.revision,
      reason: 'review-failed',
      detail: 'the reviewer run died after asking for evidence',
      expectedReviewerId: REVIEWER,
      meta: meta('escalate-evidence'),
    })
    assert.equal(escalated.ok, true, escalated.ok ? '' : escalated.error.message)
    assert.equal(escalated.value.claim.state, 'escalated')
  } finally {
    h.close()
  }

  // A queued review is the pre-claim failure: without the failed run's reviewer the
  // trusted walk is refused and nothing moves.
  const queued = await harness()
  try {
    const refused = await queued.queue.escalateUnresolvedReview({
      reviewId: queued.reviewId,
      expectedRevision: 1,
      reason: 'review-failed',
      detail: 'no run ever claimed this',
      meta: meta('escalate-queued-no-reviewer'),
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'TASK_CONFLICT')
    assert.match(refused.error.message, /failed run's reviewer/)
    assert.equal(queued.queue.reviewOf(queued.reviewId).state, 'queued', 'the refusal changed no state')
    assert.equal(await queued.taskState(), 'awaiting-review', 'a refused escalation moves nothing')

    // With it, the trusted pre-claim walk records the holder, walks the review and
    // moves the task: a terminal failure before the claim is never stranded.
    const trusted = await queued.queue.escalateUnresolvedReview({
      reviewId: queued.reviewId,
      expectedRevision: 1,
      reason: 'review-failed',
      detail: 'the claim was refused with SECURITY_DENIED',
      expectedReviewerId: REVIEWER,
      meta: meta('escalate-queued-trusted'),
    })
    assert.equal(trusted.ok, true, trusted.ok ? '' : trusted.error.message)
    assert.equal(trusted.value.claim.state, 'escalated')
    assert.equal(trusted.value.claim.reviewerId, REVIEWER, 'the trusted holder is the failed run’s reviewer')
    assert.equal(trusted.value.attention.reason, 'review-failed')
    assert.equal(trusted.value.attention.gate, undefined, 'a pre-claim failure names no §28 gate')
    assert.equal(await queued.taskState(), 'needs-attention')
    const stored = queued.state.store.transaction(tx => tx.get('SELECT state, reviewer_id, escalation FROM review_claim WHERE review_id = ?', queued.reviewId))
    assert.equal(stored.state, 'escalated')
    assert.equal(stored.reviewer_id, REVIEWER)
    assert.equal(JSON.parse(stored.escalation).reason, 'review-failed')
  } finally {
    queued.close()
  }

  // Another reviewer's claim is not this failed run's to move.
  const foreign = await harness()
  try {
    const claimed = foreign.queue.claimReview({ reviewId: foreign.reviewId, expectedRevision: 1, actor: REVIEWER_ACTOR, meta: meta('claim') })
    const refused = await foreign.queue.escalateUnresolvedReview({
      reviewId: foreign.reviewId,
      expectedRevision: claimed.value.claim.revision,
      reason: 'review-failed',
      detail: 'someone else holds it',
      expectedReviewerId: 'Neo-9',
      meta: meta('escalate-foreign'),
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'TASK_CONFLICT')
    assert.equal(foreign.queue.reviewOf(foreign.reviewId).state, 'claimed', 'the refusal changed no state')
    assert.equal(await foreign.taskState(), 'awaiting-review')
  } finally {
    foreign.close()
  }
})

test('T05-D2b: escalateUnresolvedReview enforces the observed revision before any walk or task move', async () => {
  const h = await harness()
  try {
    // Queued: a stale revision is refused with the queue's own code, and neither the
    // review nor the task moves (the trusted walk must not start on a stale read).
    const stale = await h.queue.escalateUnresolvedReview({
      reviewId: h.reviewId,
      expectedRevision: 99,
      reason: 'review-failed',
      detail: 'stale caller',
      expectedReviewerId: REVIEWER,
      meta: meta('stale-queued'),
    })
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'STALE_REVISION')
    assert.equal(stale.error.details.expectedRevision, 99)
    assert.equal(stale.error.details.currentRevision, 1)
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'queued', 'the stale refusal changed no review state')
    assert.equal(await h.taskState(), 'awaiting-review', 'the stale refusal moved no task')

    // Held: the same CAS applies; a fresh revision succeeds.
    const claimed = h.queue.claimReview({ reviewId: h.reviewId, expectedRevision: 1, actor: REVIEWER_ACTOR, meta: meta('claim') })
    assert.equal(claimed.ok, true, claimed.ok ? '' : claimed.error.message)
    const staleHeld = await h.queue.escalateUnresolvedReview({
      reviewId: h.reviewId,
      expectedRevision: claimed.value.claim.revision + 5,
      reason: 'review-failed',
      detail: 'stale caller on a held review',
      expectedReviewerId: REVIEWER,
      meta: meta('stale-held'),
    })
    assert.equal(staleHeld.ok, false)
    assert.equal(staleHeld.error.code, 'STALE_REVISION')
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'claimed')
    assert.equal(await h.taskState(), 'awaiting-review')
    const fresh = await h.queue.escalateUnresolvedReview({
      reviewId: h.reviewId,
      expectedRevision: claimed.value.claim.revision,
      reason: 'review-failed',
      detail: 'fresh revision',
      expectedReviewerId: REVIEWER,
      meta: meta('fresh-held'),
    })
    assert.equal(fresh.ok, true, fresh.ok ? '' : fresh.error.message)
    assert.equal(fresh.value.claim.state, 'escalated')
  } finally {
    h.close()
  }
})

// ------------------------------------------------- the runner: item 1, item 3

test('T05-D2b item 1: a terminal reviewer failure becomes durable review-failed attention with no decision, once', async () => {
  const h = await harness()
  try {
    const { runner } = runnerOver(h, { runs: fakeRuns({ outcome: 'failed' }) })
    const step = await runner.admit(admissionOf(h))
    assert.equal(step.outcome, 'failed', step.reason)
    assert.equal(step.code, 'NO_VERDICT')
    assert.equal(h.book.read(h.reviewId).state, 'failed')

    // The same admission call sweeps: the durable attention exists without a timer.
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'escalated')
    assert.equal(await h.taskState(), 'needs-attention')
    const escalated = runner.entries().filter(entry => entry.outcome === 'escalated')
    assert.equal(escalated.length, 1)
    assert.equal(escalated[0].reviewId, h.reviewId)
    assert.equal(escalated[0].escalation, 'raised')
    assert.equal(runner.stats().escalated, 1)
    assert.equal(runner.stats().escalationDeferred, 0)

    // Exactly one attention record; a failure has no gate and therefore no decision.
    const attentionId = controller.reviewAttentionArtifactId(h.reviewId, 'review-failed')
    const audits = h.attentionAudits().filter(entry => entry.artifactId === attentionId)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].type, 'task.modified')
    assert.notEqual(h.state.store.read(reader => evidence.findArtifact(reader, attentionId)), undefined)
    assert.equal(h.decisions.getDecision(controller.reviewEscalationDecisionId(h.reviewId)), undefined)
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0)
    const row = h.state.store.transaction(tx => tx.get('SELECT escalation FROM review_claim WHERE review_id = ?', h.reviewId))
    assert.equal(JSON.parse(row.escalation).reason, 'review-failed')
    assert.equal(JSON.parse(row.escalation).gate, undefined)

    // The durable acknowledgement retires the row: a second pass has no escalation
    // work left and writes nothing new (the re-raise is not how idempotency is kept).
    const again = await runner.reconcile()
    assert.deepEqual(again, [], 'the acknowledged failure is not swept again')
    assert.equal(h.attentionAudits().filter(entry => entry.artifactId === attentionId).length, 1)
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0)
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'escalated')
    assert.deepEqual(h.book.failedPendingEscalation(16), [], 'the row is durably acknowledged')
    const acknowledgement = h.state.store.transaction(tx => tx.get('SELECT escalated_at, escalation_attempted_at FROM review_run WHERE review_id = ?', h.reviewId))
    assert.equal(typeof acknowledgement.escalated_at, 'number', 'both acknowledgement columns are stamped')
  } finally {
    h.close()
  }
})

test('T05-D2b fix: a terminal failure before the claim is escalated through the trusted pre-claim walk (no stranded review)', async () => {
  const h = await harness()
  try {
    // The declared reviewer holds an implementation-write permission, so the real
    // queue refuses the claim with `SECURITY_DENIED`: the admission fails before it
    // ever holds the review, and the book cannot reopen the non-retryable failure.
    const { runner, runs } = runnerOver(h, {
      reviewer: () => ({ permissions: ['workspace.write'], preset: 'reviewer' }),
      runs: fakeRuns(),
    })
    const step = await runner.admit(admissionOf(h))
    assert.equal(step.outcome, 'failed')
    assert.equal(step.code, 'SECURITY_DENIED')
    assert.equal(h.book.read(h.reviewId).state, 'failed')
    assert.equal(runs.calls.length, 0, 'no reviewer session was started')

    // The same admission sweeps: the queued review is escalated trustedly for the
    // failed run's reviewer, the task is in `needs-attention`, and the attention is
    // durable — the review is not left queued forever beside a failed run row.
    const claim = h.queue.reviewOf(h.reviewId)
    assert.equal(claim.state, 'escalated')
    assert.equal(claim.reviewerId, REVIEWER)
    assert.equal(await h.taskState(), 'needs-attention')
    const attentionId = controller.reviewAttentionArtifactId(h.reviewId, 'review-failed')
    assert.equal(h.attentionAudits().filter(entry => entry.artifactId === attentionId).length, 1)
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0, 'a failure files no decision')
    assert.equal(h.book.failedPendingEscalation(16).length, 0, 'the pre-claim failure is durably acknowledged')

    // A later admission cannot run the dead review: pre-fix it was a `duplicate` of the
    // stranded failed run; after the escalation it is refused because the review left
    // `queued`. Either way, no second run and no second attention is the invariant.
    const second = await runner.admit(admissionOf(h))
    assert.equal(second.outcome, 'refused')
    assert.equal(second.code, 'TASK_CONFLICT')
    assert.equal(h.book.read(h.reviewId).state, 'failed', 'the failed run row was not re-settled')
    assert.deepEqual(await runner.reconcile(), [])
    assert.equal(runner.entries().filter(entry => entry.outcome === 'escalated').length, 1)
    assert.equal(h.attentionAudits().filter(entry => entry.artifactId === attentionId).length, 1)
  } finally {
    h.close()
  }
})

test('T05-D2b item 3: a retryable unbound failure is reopened by the existing pass, never escalated', async () => {
  const h = await harness()
  try {
    let bind = false
    const runs = {
      calls: [],
      port: sessions => ({
        async run(request, meta) {
          runs.calls.push(request.runId)
          if (!bind) return { ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'no session runtime yet' }, meta }
          await sessions.register('S-1', request.attemptId)
          h.book.record('S-1', { verdict: 'approve', summary: 'the change is right' })
          return { ok: true, value: { runId: request.runId, attemptId: request.attemptId, outcome: 'completed', sessionId: 'S-1', artifactRefs: [] }, meta }
        },
        async resume() { throw new Error('nothing to adopt') },
      }),
    }
    const carrier = carrierOver(h)
    const { runner } = runnerOver(h, { runs, carrier })
    const first = await runner.admit(admissionOf(h))
    assert.equal(first.outcome, 'failed')
    assert.equal(first.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(h.book.read(h.reviewId).state, 'failed')
    assert.equal(h.book.retryable().length, 1, 'the unused failure is retryable')
    // Not escalation work: no claim move, no attention, no decision.
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'reviewing')
    assert.equal(h.attentionAudits().length, 0)
    assert.equal(runner.stats().escalated, 0)

    bind = true
    const [second] = await runner.reconcile()
    assert.equal(second.outcome, 'ruled', second.reason)
    assert.equal(h.attentionAudits().length, 0, 'the reopened run never escalates')
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0)
  } finally {
    h.close()
  }
})

// ---------------------------------------------- the runner: item 2 (escalate verdict)

test('T05-D2b item 2: an escalate verdict rules through the review path and files exactly one reviewed decision', async () => {
  const h = await harness()
  const { runner } = runnerOver(h, {
    runs: fakeRuns({ behave: sessionId => h.book.record(sessionId, { verdict: 'escalate', summary: 'the migration is unsafe', findings: ['line 3'], gate: 'schema-migration' }) }),
  })
  try {
    const step = await runner.admit(admissionOf(h))
    assert.equal(step.outcome, 'escalated', step.reason)
    assert.equal(step.verdict, 'escalate')
    assert.equal(step.escalation, 'raised')
    assert.equal(h.book.read(h.reviewId).state, 'ruled', 'the verdict is ruled and the run settled')
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'escalated')
    assert.equal(await h.taskState(), 'needs-attention')
    const row = h.state.store.transaction(tx => tx.get('SELECT state, escalation FROM review_claim WHERE review_id = ?', h.reviewId))
    assert.equal(row.state, 'escalated')
    const stored = JSON.parse(row.escalation)
    assert.equal(stored.reason, 'review-escalated')
    assert.equal(stored.gate, 'schema-migration', 'the reviewer’s gate reached the queue’s attention record')

    const decisionId = controller.reviewEscalationDecisionId(h.reviewId)
    const decision = h.decisions.getDecision(decisionId)
    assert.ok(decision !== undefined, 'the reviewer’s escalation has a durable human question')
    assert.equal(decision.state, 'pending')
    assert.equal(decision.gate, 'schema-migration')
    assert.deepEqual([...decision.choices], ['proceed', 'rework'])
    assert.deepEqual([...decision.reasonRequired], ['rework'])
    assert.equal(decision.bindings.taskId, TASK)
    assert.equal(decision.bindings.attemptId, ATTEMPT)
    assert.equal(decision.bindings.headSha, HEAD)
    assert.equal(decision.deadlineAt, h.clock.now() + controller.DEFAULT_REVIEW_ESCALATION_DEADLINE_MS)
    assert.match(decision.question, /schema-migration/)
    assert.match(h.attentionAudits()[0].artifactId, /^review-attention-[0-9a-f]{32}$/)
    assert.equal(runner.stats().escalated, 1)

    // A replay of the whole pass adds nothing: no second decision, no second record.
    assert.deepEqual(await runner.reconcile(), [], 'a settled verdict is not pending')
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 1)
    assert.equal(h.attentionAudits().length, 1)
  } finally {
    h.close()
  }
})

test('T05-D2b item 4: a crash between the review path ruling and the carrier is healed without a second decision', async () => {
  const h = await harness()
  try {
    // The state a crashed pass leaves: the reviewer recorded its verdict, the review
    // path ruled it (claim escalated, task needs-attention), the run is still
    // `verdict`, and the carrier never ran.
    const claimed = h.queue.claimReview({ reviewId: h.reviewId, expectedRevision: 1, actor: REVIEWER_ACTOR, meta: meta('claim') })
    const began = h.queue.beginReviewing({ reviewId: h.reviewId, expectedRevision: claimed.value.claim.revision, meta: meta('begin') })
    const ruled = await h.queue.escalateReview({
      reviewId: h.reviewId,
      expectedRevision: began.value.claim.revision,
      gate: 'schema-migration',
      reason: 'review-escalated',
      detail: 'the reviewer asked a human',
      meta: meta('rule-escalate'),
    })
    assert.equal(ruled.ok, true, ruled.ok ? '' : ruled.error.message)
    h.book.begin({ reviewId: h.reviewId, taskId: TASK, attemptId: ATTEMPT, workspaceId: WORKSPACE, reviewerId: REVIEWER, blueprintId: 'bp-review', preset: 'reviewer' })
    h.book.bind(h.reviewId, 'S-1')
    assert.equal(h.book.record('S-1', { verdict: 'escalate', summary: 'the migration is unsafe', gate: 'schema-migration' }).ok, true)

    // A launch that would throw if the crash-heal pass tried to rule a terminal review.
    const guardedLaunch = { rule: async () => { throw new Error('the crash-heal pass must not rule the review again') } }
    const { runner } = runnerOver(h, { launch: guardedLaunch })
    const records = await runner.reconcile()
    assert.equal(records.length, 1)
    assert.equal(records[0].outcome, 'escalated')
    assert.equal(records[0].escalation, 'raised')
    assert.equal(h.book.read(h.reviewId).state, 'ruled')
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 1)
    assert.equal(h.attentionAudits().length, 1)

    // A second replay reaches the same marker.
    assert.deepEqual(await runner.reconcile(), [])
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 1)
    assert.equal(h.attentionAudits().length, 1)
  } finally {
    h.close()
  }
})

// ------------------------------------------ the runner: item 4 (crash healing sweep)

/** A review claimed and begun by the fixture reviewer (the state before the session). */
function walkToReviewing(h) {
  const claimed = h.queue.claimReview({ reviewId: h.reviewId, expectedRevision: 1, actor: REVIEWER_ACTOR, meta: meta('claim') })
  assert.equal(claimed.ok, true, claimed.ok ? '' : claimed.error.message)
  const began = h.queue.beginReviewing({ reviewId: h.reviewId, expectedRevision: claimed.value.claim.revision, meta: meta('begin') })
  assert.equal(began.ok, true, began.ok ? '' : began.error.message)
  return began.value.claim
}

test('T05-D2b item 4a: a failed run with a review still under way is escalated by the sweep', async () => {
  const h = await harness()
  try {
    const claim = walkToReviewing(h)
    h.book.begin({ reviewId: h.reviewId, taskId: TASK, attemptId: ATTEMPT, workspaceId: WORKSPACE, reviewerId: REVIEWER, blueprintId: 'bp-review', preset: 'reviewer' })
    h.book.bind(h.reviewId, 'S-1')
    h.book.settle(h.reviewId, 'failed', 'NO_VERDICT', 'the reviewer session died', 'running')
    assert.equal(h.book.read(h.reviewId).state, 'failed')

    const { runner } = runnerOver(h)
    const [record] = await runner.reconcile()
    assert.equal(record.outcome, 'escalated', record.reason)
    assert.equal(record.escalation, 'raised')
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'escalated')
    assert.equal(await h.taskState(), 'needs-attention')
    assert.equal(h.attentionAudits().length, 1)
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0, 'a failure files no decision')
    assert.equal(claim.state, 'reviewing')
  } finally {
    h.close()
  }
})

test('T05-D2b item 4b: a claim already escalated with no carrier record is healed by the sweep', async () => {
  const h = await harness()
  try {
    h.book.begin({ reviewId: h.reviewId, taskId: TASK, attemptId: ATTEMPT, workspaceId: WORKSPACE, reviewerId: REVIEWER, blueprintId: 'bp-review', preset: 'reviewer' })
    h.book.bind(h.reviewId, 'S-1')
    h.book.settle(h.reviewId, 'failed', 'NO_VERDICT', 'the reviewer session died', 'running')
    // The queue half is durable (the crash happened before the carrier ran).
    const claim = walkToReviewing(h)
    const escalated = await h.queue.escalateUnresolvedReview({
      reviewId: h.reviewId,
      expectedRevision: claim.revision,
      reason: 'review-failed',
      detail: 'the reviewer session died',
      expectedReviewerId: REVIEWER,
      meta: meta('queue-escalate'),
    })
    assert.equal(escalated.ok, true, escalated.ok ? '' : escalated.error.message)
    assert.equal(h.attentionAudits().length, 0, 'the carrier never ran')

    const { runner } = runnerOver(h)
    const [record] = await runner.reconcile()
    assert.equal(record.outcome, 'escalated', record.reason)
    assert.equal(record.escalation, 'raised')
    assert.equal(h.attentionAudits().length, 1, 'only the attention record is raised: a failure has no decision')
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0)

    // Replay: same marker, nothing new.
    await runner.reconcile()
    assert.equal(h.attentionAudits().length, 1)
  } finally {
    h.close()
  }
})

test('T05-D2b item 4c: a non-leader carrier writes nothing (LEASE_LOST); the queue half is durable and the next leader pass completes the attention', async () => {
  const h = await harness()
  try {
    walkToReviewing(h)
    h.book.begin({ reviewId: h.reviewId, taskId: TASK, attemptId: ATTEMPT, workspaceId: WORKSPACE, reviewerId: REVIEWER, blueprintId: 'bp-review', preset: 'reviewer' })
    h.book.bind(h.reviewId, 'S-1')
    h.book.settle(h.reviewId, 'failed', 'NO_VERDICT', 'the reviewer session died', 'running')

    // A carrier whose deployment states no epoch: the lease is not held. Only the
    // carrier is lease-fenced in the sweep — the queue step (review + task move) runs
    // first and commits, so a non-leader pass is expected to leave the queue half
    // durable and the durable attention unwritten.
    h.epoch.value = undefined
    const fenced = carrierOver(h)
    const { runner: nonLeader } = runnerOver(h, { carrier: fenced })
    const [deferred] = await nonLeader.reconcile()
    assert.equal(deferred.outcome, 'refused')
    assert.equal(deferred.escalation, 'deferred')
    assert.equal(deferred.code, 'LEASE_LOST')
    assert.equal(h.attentionAudits().length, 0, 'the non-leader carrier wrote no attention record')
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0, 'and no decision')
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'escalated', 'the queue half ran before the fence and is durable')
    assert.equal(await h.taskState(), 'needs-attention', 'the task move is durable too')
    assert.equal(h.book.read(h.reviewId).state, 'failed', 'the run is kept for the next pass')
    assert.equal(h.book.failedPendingEscalation(16).length, 1, 'the row rotates and stays pending')
    assert.equal(h.state.store.transaction(tx => tx.get('SELECT escalated_at FROM review_run WHERE review_id = ?', h.reviewId)).escalated_at, null, 'the attention is not acknowledged yet')

    // The next leader holds the lease and completes the same sweep: the review half is
    // already durable, so only the carrier writes and the row is acknowledged.
    h.epoch.value = 5
    const { runner: leader } = runnerOver(h)
    const [raised] = await leader.reconcile()
    assert.equal(raised.outcome, 'escalated', raised.reason)
    assert.equal(raised.escalation, 'raised')
    assert.equal(h.attentionAudits().length, 1)
    assert.equal(h.book.failedPendingEscalation(16).length, 0)
    assert.equal(typeof h.state.store.transaction(tx => tx.get('SELECT escalated_at FROM review_run WHERE review_id = ?', h.reviewId)).escalated_at, 'number')
  } finally {
    h.close()
  }
})

/** Move the fixture task to `reviewing`, the state the review path leaves it in. */
function putTaskReviewing(h) {
  h.graph.put({ id: TASK, workspaceId: WORKSPACE, title: 'Task 1', description: 'Do the work', state: 'reviewing', revision: 2, dependsOn: [] })
}

// ---------------------------------------- the runner: item 5 (approved catch-up)

test('T05-D2b item 5: an approved review with a failed run is caught up, never escalated', async () => {
  const h = await harness()
  try {
    putTaskReviewing(h)
    const claim = walkToReviewing(h)
    const approved = await h.queue.approveReview({
      reviewId: h.reviewId,
      expectedRevision: claim.revision,
      actor: REVIEWER_ACTOR,
      worktree: { worktreeId: ATTEMPT, cwd: `C:/tmp/dsh-mywork-review-escalation/${ATTEMPT}`, baseSha: BASE },
      meta: meta('approve'),
    })
    assert.equal(approved.ok, true, approved.ok ? '' : approved.error.message)
    assert.equal(approved.value.claim.state, 'approved')
    // The crash left the task behind the review line and the run row failed.
    h.book.begin({ reviewId: h.reviewId, taskId: TASK, attemptId: ATTEMPT, workspaceId: WORKSPACE, reviewerId: REVIEWER, blueprintId: 'bp-review', preset: 'reviewer' })
    h.book.bind(h.reviewId, 'S-1')
    h.book.settle(h.reviewId, 'failed', 'RUN_INTERRUPTED', 'the process died mid-approval', 'running')

    const { runner } = runnerOver(h)
    const [record] = await runner.reconcile()
    assert.equal(record.outcome, 'ruled', record.reason)
    assert.match(record.reason, /catch-up/)
    assert.equal(await h.taskState(), 'approved', 'the interrupted approval is finished')
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'approved')
    assert.equal(h.attentionAudits().length, 0, 'nothing is escalated')
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0)
    assert.equal(runner.stats().escalated, 0)
  } finally {
    h.close()
  }
})

test('T05-D2b item 5: an approved catch-up that cannot run is deferred, not wedged or escalated', async () => {
  const h = await harness()
  try {
    putTaskReviewing(h)
    const claim = walkToReviewing(h)
    const approved = await h.queue.approveReview({
      reviewId: h.reviewId,
      expectedRevision: claim.revision,
      actor: REVIEWER_ACTOR,
      worktree: { worktreeId: ATTEMPT, cwd: `C:/tmp/dsh-mywork-review-escalation/${ATTEMPT}`, baseSha: BASE },
      meta: meta('approve'),
    })
    assert.equal(approved.ok, true, approved.ok ? '' : approved.error.message)
    h.book.begin({ reviewId: h.reviewId, taskId: TASK, attemptId: ATTEMPT, workspaceId: WORKSPACE, reviewerId: REVIEWER, blueprintId: 'bp-review', preset: 'reviewer' })
    h.book.bind(h.reviewId, 'S-1')
    h.book.settle(h.reviewId, 'failed', 'RUN_INTERRUPTED', 'the process died mid-approval', 'running')

    const { runner } = runnerOver(h, { reviewer: () => undefined })
    const [record] = await runner.reconcile()
    assert.equal(record.escalation, 'deferred', record.reason)
    assert.equal(record.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'approved', 'the claim is not dragged')
    assert.equal(h.attentionAudits().length, 0)
  } finally {
    h.close()
  }
})

// ------------------------------------------------- negative control (item 6)

test('T05-D2b item 6: without the carrier the terminal failure keeps the pre-D2b behaviour and records unavailable', async () => {
  const h = await harness()
  try {
    const { runner } = runnerOver(h, { noCarrier: true, runs: fakeRuns({ outcome: 'failed' }) })
    const step = await runner.admit(admissionOf(h))
    assert.equal(step.outcome, 'failed')
    assert.equal(h.book.read(h.reviewId).state, 'failed')
    // Nothing durable: the review stays where the old runner left it.
    assert.equal(h.queue.reviewOf(h.reviewId).state, 'reviewing')
    assert.equal(await h.taskState(), 'awaiting-review')
    assert.equal(h.attentionAudits().length, 0)
    assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0)
    const [sweep] = await runner.reconcile()
    assert.equal(sweep.escalation, 'unavailable')
    assert.equal(sweep.code, 'ADAPTER_UNAVAILABLE')
    assert.match(sweep.reason, /no review escalation carrier/)
    assert.equal(h.attentionAudits().length, 0)
  } finally {
    h.close()
  }
})

// ------------------------------------------- the book's bounded escalation read

test('T05-D2b: failedPendingEscalation answers exactly the terminal failures the retryable pass does not', async () => {
  const h = await harness()
  try {
    const book = h.book
    const start = id => ({ reviewId: id, taskId: TASK, attemptId: ATTEMPT, workspaceId: WORKSPACE, reviewerId: REVIEWER, blueprintId: 'bp-review', preset: 'reviewer' })
    // Retryable and unbound: the existing pass reopens it, never the escalation sweep.
    book.begin(start('R-retryable'))
    book.settle('R-retryable', 'failed', 'ADAPTER_UNAVAILABLE', 'no runtime')
    // Terminal and bound.
    book.begin(start('R-terminal-bound'))
    book.bind('R-terminal-bound', 'S-1')
    book.settle('R-terminal-bound', 'failed', 'NO_VERDICT', 'silent')
    // Terminal and unbound (the code cannot pass).
    book.begin(start('R-terminal-unbound'))
    book.settle('R-terminal-unbound', 'failed', 'SECURITY_DENIED', 'writable scope')
    // Under way: not a failure at all.
    book.begin(start('R-pending'))

    assert.deepEqual(book.retryable().map(row => row.reviewId), ['R-retryable'])
    assert.deepEqual(
      book.failedPendingEscalation(16).map(row => row.reviewId).sort(),
      ['R-terminal-bound', 'R-terminal-unbound'],
    )
    assert.equal(book.failedPendingEscalation(1).length, 1, 'the sweep is bounded')
    assert.throws(() => book.failedPendingEscalation(0), TypeError)
  } finally {
    h.close()
  }
})

// ------------------------------- escalation acknowledgement and fair rotation (fix P1)

/**
 * A sweep harness over `count` synthetic terminal reviewer failures.
 *
 * The review queue is a map — the queue is not the seam these tests measure — with
 * every claim `reviewing` and owned by its failed run, so the sweep's failure arm is
 * reachable. The carrier is the real one unless a test wraps it, and the database is
 * the canonical schema plus the acknowledgement migration.
 */
async function sweepHarness(count) {
  const state = await openEscalationState()
  const clock = manualClock(10_000)
  const book = controller.createReviewRunBook(() => state.store, clock)
  const claims = new Map()
  for (let index = 0; index < count; index += 1) {
    const reviewId = `R-sweep-${String(index).padStart(2, '0')}`
    const taskId = `task-${index}`
    const attemptId = `attempt-${index}`
    book.begin({ reviewId, taskId, attemptId, workspaceId: WORKSPACE, reviewerId: 'reviewer-1', blueprintId: 'bp-review', preset: 'reviewer' })
    book.settle(reviewId, 'failed', 'EVIDENCE_UNREADABLE', 'terminal failure')
    claims.set(reviewId, Object.freeze({
      reviewId, taskId, attemptId, workspaceId: WORKSPACE, state: 'reviewing', revision: 3,
      reviewerId: 'reviewer-1', headSha: HEAD, requestedAt: 1, updatedAt: 1,
    }))
  }
  const queue = {
    reviewOf: reviewId => claims.get(reviewId),
    evidenceOf: () => undefined,
    escalateUnresolvedReview: async command => {
      const current = claims.get(command.reviewId)
      const claim = Object.freeze({ ...current, state: 'escalated', revision: current.revision + 1 })
      claims.set(command.reviewId, claim)
      return { ok: true, value: { claim } }
    },
  }
  const realCarrier = controller.createReviewEscalation({ store: () => state.store, clock })
  const makeRunner = (overrides = {}) => controller.createReviewRunner({
    store: () => state.store,
    queue: () => overrides.queue ?? queue,
    launch: () => undefined,
    escalation: overrides.carrier ?? realCarrier,
    book,
    runs: () => { throw new Error('no model run is allowed in the sweep-starvation probe') },
    requests: { registerReview: () => {} },
    reviewer: () => ({ permissions: ['workspace.read', 'git.read'], preset: 'reviewer' }),
    artifact: () => { throw new Error('no artifact read is allowed in the sweep-starvation probe') },
    controllerEpoch: () => 1,
    leaseMs: 60_000,
    clock,
  })
  return {
    state,
    clock,
    book,
    claims,
    queue,
    makeRunner,
    /** How many durable attention records one review has: the artifact and the audit must be exactly one each. */
    attentionOf(reviewId) {
      const artifactId = controller.reviewAttentionArtifactId(reviewId, 'review-failed')
      const audits = state.store.read(reader => evidence.readAuditLog(reader, { workspaceId: WORKSPACE, type: 'task.modified' }))
        .filter(entry => entry.artifactId === artifactId)
      const artifact = state.store.read(reader => evidence.findArtifact(reader, artifactId))
      return { artifacts: artifact === undefined ? 0 : 1, audits: audits.length }
    },
    /** The reviews whose durable attention record exists. */
    attentionIds() {
      return [...claims.keys()].filter(reviewId => this.attentionOf(reviewId).artifacts === 1)
    },
    close() {
      state.close()
    },
  }
}

test('T05-D2b fix P1: twenty terminal failures all get exactly one durable attention record across restarted passes', async () => {
  const h = await sweepHarness(20)
  try {
    // One fresh runner per pass is a process restart: the only continuity is durable.
    const first = await h.makeRunner().reconcile({ admitting: false })
    assert.ok(first.filter(record => record.escalation === 'raised').length > 0)
    assert.ok(h.attentionIds().length < 20, 'one bounded pass cannot reach every failure')
    for (let pass = 0; pass < 2; pass += 1) await h.makeRunner().reconcile({ admitting: false })

    assert.equal(h.attentionIds().length, 20, 'every terminal failure is escalated eventually')
    for (const reviewId of h.claims.keys()) {
      assert.deepEqual(h.attentionOf(reviewId), { artifacts: 1, audits: 1 }, `${reviewId} has exactly one attention record`)
    }
    assert.ok([...h.claims.values()].every(claim => claim.state === 'escalated'), 'every review is escalated')

    // A further restarted pass has nothing left and duplicates nothing.
    assert.deepEqual(await h.makeRunner().reconcile({ admitting: false }), [])
    for (const reviewId of h.claims.keys()) {
      assert.deepEqual(h.attentionOf(reviewId), { artifacts: 1, audits: 1 }, `${reviewId} is not duplicated`)
    }
  } finally {
    h.close()
  }
})

test('T05-D2b fix P1: permanently failing escalations rotate behind the others instead of starving them', async () => {
  const h = await sweepHarness(26)
  try {
    const stuck = new Set([...h.claims.keys()].slice(0, 16))
    const healthy = [...h.claims.keys()].filter(reviewId => !stuck.has(reviewId))
    const realCarrier = controller.createReviewEscalation({ store: () => h.state.store, clock: h.clock })
    const carrier = {
      async raise(facts, meta) {
        if (stuck.has(facts.reviewId)) {
          return { ok: false, error: { code: 'LEASE_LOST', message: 'no lease for this row', details: { reason: 'lease-lost' } } }
        }
        return realCarrier.raise(facts, meta)
      },
    }

    // Pass 1: the bounded window is entirely filled by the permanently failing older
    // rows, so nothing is escalated yet.
    const first = await h.makeRunner({ carrier }).reconcile({ admitting: false })
    assert.equal(h.attentionIds().length, 0, 'the oldest stuck rows took the whole window')
    assert.equal(first.filter(record => record.escalation === 'deferred').length, 16)

    // Pass 2, after a restart: attempted rows rotated to the back, so the healthy
    // newer rows are reached even though the stuck ones are older.
    await h.makeRunner({ carrier }).reconcile({ admitting: false })
    assert.deepEqual([...h.attentionIds()].sort(), [...healthy].sort(), 'no healthy row is starved')
    for (const reviewId of healthy) assert.deepEqual(h.attentionOf(reviewId), { artifacts: 1, audits: 1 })

    // The stuck rows are neither lost nor acknowledged: they stay failed and pending.
    for (const reviewId of stuck) {
      assert.equal(h.book.read(reviewId).state, 'failed', `${reviewId} stays failed`)
      assert.equal(h.book.failedPendingEscalation(32).some(row => row.reviewId === reviewId), true, `${reviewId} is retried later`)
      assert.deepEqual(h.attentionOf(reviewId), { artifacts: 0, audits: 0 })
    }
  } finally {
    h.close()
  }
})

// ---------------------------------------- an unknown end preserves the bound session

test('review recovery: a real attempt port retains a session when start throws after binding', async () => {
  const h = await harness()
  try {
    let starts = 0
    const adopted = []
    const checkpoints = controller.createAttemptRunCheckpointStore(() => h.state.store, h.clock)
    const runtime = {
      async start(request, options) {
        starts += 1
        await options.beforePrompt({ sessionId: 'S-real', turnFloor: 4 })
        throw new Error('transport lost after prompt admission')
      },
      async resume(request) {
        adopted.push(request.sessionId)
        assert.equal(h.book.record(request.sessionId, { verdict: 'approve', summary: 'Recovered the original session.' }).ok, true)
        return { runId: request.runId, sessionId: request.sessionId, turnFloor: 99 }
      },
      async status(handle) {
        assert.equal(handle.turnFloor, 4, 'adoption preserves the pre-prompt floor')
        return { ...handle, running: false, lastTurnEnd: { turn: 5, kind: 'completed' } }
      },
      async events() { return [] },
    }
    const { runner } = runnerOver(h, { runs: { port: sessions => controller.createAttemptRunPort({ runtime, clock: h.clock, sessions, checkpoints }) } })
    const first = await runner.admit(admissionOf(h))
    assert.equal(first.outcome, 'refused')
    assert.equal(first.code, 'RUN_INTERRUPTED')
    const row = h.book.read(h.reviewId)
    assert.equal(row.state, 'running')
    assert.equal(checkpoints.load(row.runId).handle.sessionId, 'S-real')
    const [recovered] = await runner.reconcile({ admitting: false })
    assert.equal(recovered.outcome, 'ruled')
    assert.deepEqual(adopted, ['S-real'])
    assert.equal(starts, 1)
    assert.equal(h.attentionAudits().length, 0)
  } finally { h.close() }
})

for (const outage of ['unknown', 'refused', 'throws', 'yielded', 'verdict-then-throws']) {
  test(`review recovery: ${outage} preserves the bound run and accepts its original session's verdict`, async () => {
    const h = await harness()
    try {
      const runs = fakeRuns({ unknown: true })
      const startPort = runs.port
      const adopted = []
      let healthy = false
      runs.port = sessions => ({
        ...startPort(sessions),
        async resume(request, meta) {
          adopted.push(request.sessionId)
          if (healthy || outage === 'verdict-then-throws') {
            assert.equal(h.book.record(request.sessionId, { verdict: 'approve', summary: 'Verified after recovery.' }).ok, true)
            if (outage === 'verdict-then-throws') throw new Error('status became unreadable after the verdict')
            return core.ok({ ...request, outcome: 'completed', artifactRefs: [] }, meta)
          }
          if (outage === 'throws') throw new Error('temporary adoption outage')
          if (outage === 'refused') return core.fail(new core.MyWorkError('ADAPTER_UNAVAILABLE', 'temporary owner refusal'), meta)
          return core.ok({ ...request, report: outage === 'yielded' ? 'yielded' : 'state-unknown',
            reason: 'temporary observation outage', decisionId: 'decision', artifactRefs: [] }, meta)
        },
      })
      const { runner } = runnerOver(h, { runs })
      const first = await runner.admit(admissionOf(h))
      assert.equal(first.outcome, 'refused')
      assert.equal(first.code, 'RUN_INTERRUPTED')
      assert.equal(h.book.read(h.reviewId).state, 'running')
      const [next] = await runner.reconcile({ admitting: false })
      if (outage !== 'verdict-then-throws') {
        assert.equal(next.outcome, 'refused')
        assert.equal(h.book.read(h.reviewId).state, 'running')
        assert.equal(h.queue.reviewOf(h.reviewId).state, 'reviewing')
        assert.equal(h.attentionAudits().length, 0)
        healthy = true
        const [recovered] = await runner.reconcile({ admitting: false })
        assert.equal(recovered.outcome, 'ruled')
      } else {
        assert.equal(next.outcome, 'ruled', 'a recorded verdict wins over a later observation failure')
      }
      assert.equal(h.book.read(h.reviewId).state, 'ruled')
      assert.equal(h.queue.reviewOf(h.reviewId).state, 'approved')
      assert.equal(runs.calls.filter(([kind]) => kind === 'run').length, 1, 'recovery never creates or prompts a replacement')
      assert.ok(adopted.length > 0)
      assert.ok(adopted.every(id => id === 'S-1'))
      assert.equal(h.decisions.pendingDecisions({ taskId: TASK }).length, 0)
    } finally {
      h.close()
    }
  })
}
