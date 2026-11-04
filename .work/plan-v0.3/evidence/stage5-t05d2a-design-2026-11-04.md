# Stage 5 T05-D2a — design: autonomous approved → integration with a durable human gate

Status: internal design note for the slice implemented 2026-11-04. The report of
what was actually delivered is `stage5-t05d2a-2026-11-04.md`.

Base: `a923b31` + uncommitted T07-C / reviewer-recovery / board-review fixes in the
working tree (do not overwrite: `review-run.ts`, `app.ts`, `index.ts`,
`web-routes.ts`, `board-*.ts`, `invariant.ts`, `human-decision-commands.ts`,
`tests/review-run.test.mjs`, `tests/board-*.test.mjs`). This slice is additive on
top of them.

## Why this slice

Plan 24 §1.1 states the place stopped after T05-C, T05-D1 and T07-C. The next
slice, named T05-D2 by §1.1:34-35 and §13:681, is the remainder of T05-D §369 plus
the delivery check §370. Its content: `approve → integrate/finalize`, an
integration human gate that creates a T07 `HumanDecision`, consumption of the
answer before Git, crash-safe continuation, failed-review handling and the
composed acceptance path.

Recon (2026-11-04) established the exact interruption:

- After `ReviewLaunch.rule` approves a review, the task reaches `approved`
  (`review-launch.ts:1129`) and **nothing ever calls `integration.integrate`**;
  `approved` is not admissible for worker or review work.
- The integration composition is not created in the embedded deployment:
  `index.ts` passes no `integrationAttention`, so `app.ts:2491` yields
  `integration === undefined` and `missing:['attention']`.
- `IntegrationAttentionWriter` has no production implementation; `HumanDecision`
  has a durable store/commands (T07-C) but no integration consumer.
- `IntegrationDecisionRequest` (integrator.ts:339) carries no workspace / head /
  config binding, and the integrator has no pre-Git approval gate at all: gates
  run only after landing (`integrator.ts:981-1044`), so Git currently has no
  human gate.

## Decisions taken for this slice

1. **Gate category reuses the existing §28 catalogue: `gate: 'release'`.**
   ADR-034 freezes `HumanGate` ("остаётся как есть"; a new value needs its own
   migration) and plan T07 requires the catalogue keep its meaning. Landing an
   approved change into the shared target branch is the point where the
   deployment releases the work; `release` is the only catalogue category whose
   existing meaning applies, and inventing a sixth value would be new vocabulary
   the plan forbids. Recorded as an interpretation for the owner, not as an
   implicit fact.
2. **The gate is inside the integrator, before any Git effect.** A controller
   wrapper could not place the durable decision marker on the operation row
   atomically; the operation row only exists after `integrate` inserts it. So
   `resume()` asks/reads the approval before `ensureIntegrating()` and before
   `land()`.
3. **Waiting is a successful, non-terminal outcome.** `integrate` answers
   `ok(outcome)` with `outcome.approval.state = 'pending'` and the operation row
   staying in `landing`; it does not move the task to `integrating` while a human
   is being asked. A rejection/expiry/cancellation is a typed refusal and the
   operation is settled as `needs-attention` (expired uses the existing
   `human-gate-deadline-exceeded` reason per ADR-034 §7).
4. **Deterministic identities.** Decision id and integration operation id derive
   from the review/operation identity with a truncated SHA-256, keeping every id
   inside the existing 64-character budget (R-84): `integration operation id =
   integrate-<32 hex>`, `decision id = gate-<32 hex>`, both computed from the
   immutable review/operation key, so retries replay instead of duplicating.
5. **The continuation is a reconciliation pass, not a new queue or scheduler
   kind.** `integrationContinuation.reconcile()` runs on the same safety tick as
   the review runner, at activation and on `resumeAdmission`. It resumes open
   integration operations and (only while admission is open) starts integrations
   of approved reviews. No new table, no new `SchedulerWorkKind`.
6. **No contracts package change in this slice.** Bindings use the existing
   `HumanDecisionBindings` (`taskId`, `attemptId`, `headSha`, `configRevision`);
   base/diff immutability comes from the integration operation row (its identity
   columns never change), epoch enforcement from the T07-C answer path.
7. **Deadline is a declared policy constant**, `DEFAULT_INTEGRATION_APPROVAL_
   DEADLINE_MS = 24h`, exported and documented; wiring it to workspace
   declarations is a deliberate later step (T05-A style policy), noted as a limit.

## Interfaces

### `packages/execution/src/integrator.ts`

```ts
export type IntegrationApprovalState = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'

export interface IntegrationApproval {
  readonly decisionId: string
  readonly state: IntegrationApprovalState
}

/** Where the integrator files and reads the human approval of one operation. */
export interface IntegrationApprovalPort {
  /** File the approval of `operation`; idempotent per operation. Returns the decision id. */
  request(operation: IntegrationOperationRecord, meta: OperationMeta, options?: GitCallOptions): Promise<Result<string>>
  /** Read the approval named by `operation.decisionMarker` (or its deterministic id). */
  read(operation: IntegrationOperationRecord, meta: OperationMeta, options?: GitCallOptions): Promise<Result<IntegrationApproval>>
}
```

- `IntegratorDeps.approval: IntegrationApprovalPort` — **required** (fail-closed:
  there is no integration without a human gate in this build).
- `IntegrationOutcome.approval: IntegrationApproval | null`.
- New refusal reasons: `approval-rejected` → `GATE_CANCELLED`,
  `approval-expired` → `GATE_EXPIRED`, `approval-cancelled` → `GATE_CANCELLED`.
- `resume()` order: replay → read subject → `ensureApproval` (request on first
  pass, record `decision_marker` under CAS, then read) → pending ⇒ `ok(outcome)`
  with no graph/Git write → approved ⇒ revalidate approved substrate (review
  current, attempt head, diff hash) → `ensureIntegrating` → land → gates →
  finalize → rejected/expired/cancelled ⇒ `settleApproval` (task
  `needs-attention`, attention raised, operation settled).

### `packages/execution/src/integration-schema.ts`

`listOpenIntegrationOperations(executor): readonly IntegrationOperationRecord[]`
— rows whose state is not terminal, ordered by `created_at`, exported through
`packages/execution/src/index.ts`.

### `packages/execution/src/review-queue.ts`

`approvedReviews(workspaceId?): readonly ReviewClaim[]` — the reviewed attempts
whose review is `approved`, oldest first; the continuation's durable source of
"what may be integrated".

### `packages/controller/src/integration-approval.ts`

`createIntegrationApproval({ store, clock, decisions, readDecision,
configRevision, deadlineMs }): IntegrationApprovalPort` — maps an operation to a
`HumanDecisionRequest` (`gate:'release'`, choices `['approve','reject']`,
`reasonRequired:['reject']`, bindings from the operation row), reads the stored
decision and verifies the bindings at consumption time:

| check at read | refusal |
|---|---|
| decision missing / store closed | `ADAPTER_UNAVAILABLE` |
| foreign workspace / task / attempt | `CONTRACT_MISMATCH` |
| `bindings.headSha !== operation.approvedHeadSha` | `STALE_APPROVAL` |
| current config revision ≠ `bindings.configRevision` | `STALE_APPROVAL` |

### `packages/controller/src/integration-attention.ts`

`createIntegrationAttention({ store, clock, decisions }): IntegrationAttentionWriter`
— `attention()` appends a durable audit row (`task.modified`, deterministic id)
and returns its marker; `decision()` files the conflict-escalation decision
through the same `HumanDecision` store (`gate:'release'`, the existing
`INTEGRATION_DECISION_OPTIONS`), so a composition that cannot report a conflict
still cannot run.

### `packages/controller/src/integration-continuation.ts`

`createIntegrationContinuation({ store, graph, queue, integration, clock,
controllerEpoch, diagnostics?, maxStartsPerPass? })`

- `reconcile({ admitting })`: (1) resume every open integration operation
  (`listOpenIntegrationOperations` → `integrate` with the recorded operation id);
  (2) when `admitting`, start integrations of `approvedReviews` whose task is
  `approved` and whose deterministic operation id has no row yet, bounded by
  `maxStartsPerPass` (default 8).
- `operationIdFor(reviewId)` / `integrationOperationId(reviewId)` deterministic.
- Never throws for a port refusal; records outcome counters for diagnostics.

### Production wiring (`app.ts`, `index.ts`)

- When `options.integrationAttention` is absent the application composes the
  production attention/approval pair from its own store and `humanDecisions`; the
  `attention` seam leaves `missingSeams`, so `integration.composed` is true in
  the delivered deployment.
- `integrationContinuation` is created where integration, the review queue and
  the graph exist; its `reconcile` is tracked (never awaited) on the safety tick,
  at activation, and on `resumeAdmission`, mirroring the T05-D1 review runner.
- The application surface reports `integration.composed`, the approval port and
  continuation counters for the acceptance test.

## Acceptance and negative controls (this slice)

1. Approved review → continuation starts integration → exactly one decision
   request, no Git effect, task still `approved`.
2. No answer → repeated reconciles produce no second decision, no landing.
3. Answer `approve` → the next reconcile lands once, gates and finalizes; a
   replay/restart between verdict, landing and finalize produces no second merge
   (integration operation replay) and no second decision.
4. Answer `reject` → typed `GATE_CANCELLED`, task `needs-attention`, zero lands.
5. Expired gate → `GATE_EXPIRED`, `human-gate-deadline-exceeded` attention, zero
   lands, answered-late refused by the store.
6. Decision bound to another head/config → `STALE_APPROVAL`, no landing; when the
   answer exists and the artifact/config moved since it was asked (the state
   cannot be healed by a retry), the task and the operation settle as
   `needs-attention` with a recorded refusal and a durable attention row instead
   of retrying forever (added by the review fix; healing is an operator action,
   T08).
7. Mutation controls: a knowingly-removed approval check makes the composed test
   land without a decision (test must fail); a knowingly-duplicated start yields
   a second decision/land (test must fail).

## Explicit limits (not this slice)

- T08 delivery/yield: answering a decision does not steer a live session; the
  continuation is a tick, not a delivery promise.
- Failed reviewer run is not yet escalated to a durable attention/decision (T05-D2b).
- GUI/CLI controls for the inbox/answer, `task.resolve-attention`,
  `resume-integration` (T08/T10), release/cutover, live profile.
- Base/diff are not separate decision binding fields; immutability is carried by
  the operation row (identity columns) and revalidation before landing.
- Deadline is a constant, not a per-workspace declared policy.
- `admitting` gates only **new** starts: the resume half of a pass may still land
  and finalize an operation whose human answer is already `approve`, even under an
  admission hold. That is deliberate — a hold pauses new work, not the completion
  of approved work — and is stated here so no caller reads the hold as a Git fence.
- A stale answer (artifact or configuration moved between the question and the
  answer) is settled with durable `needs-attention`; recovering it needs the
  operator verbs of T08. This slice does not re-open an answered decision with the
  same deterministic id.
- The composed acceptance starts from an operator-ruled approved review; the
  worker → reviewer reject → successor arm is covered by `stage4-gate` with an
  allow-all approval port. One composed chain that also runs reviewer model calls
  belongs to T05-D2b/T10 acceptance, not to this evidence.
- The full local gate runs with `TEMP`/`TMP` outside the repository: fixtures that
  spawn the real `bd` CLI would otherwise discover the repository's own `.beads`
  workspace and the repository-containment assertions refuse it.
- A **pending** decision whose configuration binding moved before the answer (the
  production carrier reports `STALE_APPROVAL` before mapping the state) is settled
  with durable `needs-attention` together with the operation, but the decision
  itself is not cancelled: it stays answerable in the inbox and such an answer is
  a no-op. Cancelling/replacing a decision is the T08 decision-delivery verb, not
  this slice; the `settleStaleApproval` doc comment says "answered approve" and is
  known to be imprecise for that path.
- `finalize` on a legacy `landed` operation with no human marker answers
  `approval-required` without a durable escalation on every call; `integrate` on
  the same row files the decision and finishes the operation, so only a caller
  that loops on `finalize` is stranded. A durable attention on that branch is a
  candidate for T08/T10.
- The settlement refusal's `details.reason` may carry the port's sub-reason
  (`head-mismatch`, `config-revision-moved`) rather than a catalogue member; it is
  a details field, not the refusal code, and is kept for diagnosis until the keys
  are unified in a later touch.


