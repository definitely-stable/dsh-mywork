# Stage 5 T05-D2b — design: failed/escalated review → durable attention + human decision

Status: internal design note for the slice implemented 2026-11-05. The delivery report
now exists: `stage5-t05d2b-2026-11-05.md`. Sections below are the design as it was
approved; the **Addendum after review (2026-11-06)** at the end records what the
independent review changed (durable escalation acknowledgement/rotation, the trusted
pre-claim escalation, the revision CAS and the P2 limit) and supersedes the stale
statements called out there. Base HEAD `9db5f9a` (`stage5/board-surface`); the carrying
evidence of the previous slice is `stage5-t05d2a-2026-11-04.md`.

## Why this slice

Plan 24 §1.1:35 names the place stopped after T05-D2a: "Для T05-D2 остаются
failed/escalated review → durable attention/human decision (T05-D2b)". Plan §T05-D:369
requires that a reject retries/reworks and an approve continues through integrate/finalize,
but says nothing about a reviewer run that **cannot** produce a usable verdict; T05-D1
evidence (stage5-t05d-review-runner-2026-11-04.md:101) records exactly that gap: a `failed`
reviewer run does not move the task to `needs-attention`, because no closed
`NeedsAttentionReason` says a reviewer needs a human, and the runner refuses to escalate an
`escalate` verdict for the same reason (review-run.ts:816-824, code `ESCALATION_HELD`).
Today such a review stays in `reviewing` forever: no board state, no durable reason, no
inbox question. T05-D2b closes that arm and proves one composed chain that includes a real
reviewer model run (fake model) through reject → successor → approve → integration human
gate → done, which T05-D2a explicitly left to this slice (stage5-t05d2a-2026-11-04.md:263-266).

## Recon: what is broken today (verified anchors)

- A reviewer run that ends without a ruled verdict either never settles (`held`, retryable)
  or settles `failed` and is **never read again**: `reconcile()` iterates only
  `pending() ∪ retryable()` (review-run.ts:1087), and `retryable()` requires
  `session_id IS NULL` + a retryable code (review-run.ts:443-449). A terminal failure is
  invisible; `review_claim` stays `reviewing`.
- `ESCALATION_HELD` keeps the verdict but deliberately fails the run (review-run.ts:816-824).
- The queue already has the domain path a human escalation needs: `escalateReview` moves the
  task (`awaiting-review|reviewing → needs-attention` are legal edges, core/task.ts:56-57),
  records the §28 gate + catalogue reason + detail in `review_claim.escalation`, and moves
  the review `reviewing|needs-evidence → escalated` (review-queue.ts:2401-2450). It is only
  unreachable because (a) no catalogue reason names a reviewer escalation and (b) it
  requires a `HumanGate` — the escalate verdict carries one, an operational failure does
  not.
- The attention catalogue is closed and additive only: `NeedsAttentionReason` and
  `NEEDS_ATTENTION_REASONS` (board.ts:410-432, :539-551); no SQL CHECK constrains a reason
  (recon: only the web locale record and the array test pin it), so **no migration is
  needed** to add one. The web locale dictionary is a typed exhaustive
  `Record<\`attention.${NeedsAttentionReason}\`, string>` (web/src/client/locales.ts:125).
- `HumanDecision` (T07-C) is durable and replay-safe; one operation opens at most one
  decision (`request_operation_id UNIQUE`), the id is caller-derived and can be
  deterministic, and a replay returns the stored opening (human-decision-store.ts:292-380).
  Its `gate` must be one of the five `HUMAN_GATES` (frozen in SQL,
  human-decision-schema.ts:35,46) — a sixth gate would need a migration, so none is invented.
- The integrator template for durable attention is `integration-attention.ts`: a
  content-addressed artifact + audit row, and (for a gate) a `HumanDecision` under a
  deterministic id; both are idempotent under replay. Review has no equivalent.
- `ReviewLaunch.rule` already implements the whole claim walk for a verdict
  (`task → reviewing`, `queued → claimed → reviewing`) and calls `escalateReview` for an
  `escalate` verdict (review-launch.ts:1013-1095, :1192-1234). Reusing it keeps one walk.

## Decisions

1. **Two new closed catalogue reasons, appended at the end (order is pinned):**
   - `review-failed` — the reviewer run ended without a verdict the review path can rule,
     and the cause is terminal (not in `REVIEW_RUN_RETRYABLE_CODES`). Source: the review
     runner's terminal `failed` settlements.
   - `review-escalated` — the reviewer stated the structured `escalate` verdict and named a
     §28 gate. Source: the review runner's escalation ruling.
   Two members rather than one because they have different sources, different human
   handling (a decision exists only for the gate a reviewer named) and different UI text;
   the plan's catalogue contract is "deterministic condition and a named source" per entry
   (board.ts:403-409). Appending costs: contracts union+array, both web dictionaries, the
   exact-array test; no CHECK, no migration.
2. **The review-queue owns both escalations; one new execution command settles a failed
   run.** `escalateReview` keeps serving the reviewer's `escalate` verdict (through
   `ReviewLaunch.rule`, with gate + `review-escalated`). A terminal reviewer failure has no
   gate and the claim may be `claimed`/`reviewing`/`needs-evidence` at the moment the run
   fails, so `ReviewQueue` gains **`escalateUnresolvedReview`**: it walks
   `claimed|needs-evidence → reviewing` (the queue already allows those transitions without
   an actor, beginReviewing takes no actor) and `queued` is refused (claiming needs a
   reviewer grant, and a queued review was never claimed by this run — a conflict, not a
   failure of this reviewer), moves the task to `needs-attention` (idempotent `moveTask`),
   transitions the review to `escalated`, records the `AttentionRequest` with optional gate
   = absent. `EscalateReviewCommand.gate` becomes optional (the `AttentionRequest.gate` is
   already optional); the reviewer path always passes it. No new queue, no new table, no
   new scheduler kind.
3. **Failed run → durable attention, no `HumanDecision`.** A technical failure has no §28
   gate to decide, and inventing a sixth gate is forbidden without a migration; the human
   action for it is an **operator resolution** (T08 `task.resolve-attention`), whose
   evidence is the durable review escalation row + the attention artifact this slice
   writes. This is an interpretation, recorded for the owner: the plan's phrase "durable
   attention/human decision" is satisfied as "durable attention for the failure arm, a
   durable HumanDecision for the escalation arm", and T08 is the consumer that turns either
   into an operator action.
4. **Escalated verdict → durable attention + a real `HumanDecision`.** The decision is
   filed by the new carrier under a deterministic id `review-gate-<32hex>` (R-84 budget),
   gate = the reviewer's own gate, choices `['proceed','rework']` (reason required for
   `rework`), deadline `DEFAULT_REVIEW_ESCALATION_DEADLINE_MS = 24h` (a declared constant,
   wired to workspace declarations later, like the integration gate), bindings
   `{taskId, attemptId, headSha}` where `headSha` is the reviewed head from
   `queue.evidenceOf(reviewId)` when readable. Its operation namespace is
   `review-escalate-<32hex>` (one operation opens at most one decision). The answer is
   recorded by T07-C and **consumed by T08** (`resolve-attention`), exactly as the T05-D2a
   approval answer is consumed by the integration continuation.
5. **One new controller carrier module `review-escalation.ts`.** It mirrors
   `integration-attention.ts`:
   - `raise(facts, meta)` writes a content-addressed artifact (`mywork.review-attention/v1`,
     kind `gate-decision`) + a `task.modified` audit row (ids derived from
     `reviewId + reason`, truncated SHA-256), and for `review-escalated` files the decision
     under the deterministic id. Both are idempotent under replay: the artifact/audit catch
     `audit-conflict` and return the same marker, the decision is read-before-write and a
     raced `TASK_CONFLICT` is healed by a re-read. All writes are refused `LEASE_LOST` when
     the deployment states an epoch and this controller does not hold the lease (the
     `integration-attention` rule).
   - facts: `{reviewId, taskId, attemptId, workspaceId, headSha?, reason, gate?, code?,
     detail, at}`; the caller (runner) assembles them from the queue claim + evidence, so
     the carrier reads only the store and the decision store.
6. **The runner sweeps escalation; no migration and no new scheduler kind.**
   - `ReviewRunBook` gains one read: `failedPendingEscalation(limit)` =
     `state='failed' AND NOT (session_id IS NULL AND code IN retryable)` ordered by
     `updated_at`, bounded (16). A retryable unbound failure is reopened by the existing
     pass; every other terminal failure is escalation work.
   - `ReviewRunnerDeps` gains an optional `escalation?: ReviewEscalationPort` (production
     always supplies it; direct unit tests without it keep the pre-D2b observable behaviour
     and the run records `escalation:'unavailable'`).
   - `admit()` and `reconcile()` end with `sweepEscalations()` (bounded; single-flight per
     review through the existing `inFlight` set). Per row: read the claim; if
     `reviewing|claimed|needs-evidence` → `queue.escalateUnresolvedReview(reason
     'review-failed')` then `carrier.raise`; if `escalated` → `carrier.raise` only
     (idempotent; this is the crash-heal path); if `approved` → best-effort approve
     catch-up through `ReviewLaunch.rule` (the terminal-approval-recovery edge
     `ReviewLaunch` already has) and record `deferred` if it cannot run; if
     `rejected|cancelled|queued|missing` → `skipped`, recorded. Re-running a sweep is safe:
     the artifact and audit ids are content-addressed and the decision is by id.
   - `rule()` for the `escalate` verdict: when the claim is already `escalated` (a previous
     pass escalated it and crashed before the carrier/settle) it skips `launch.rule` and
     only raises the carrier; otherwise it calls `launch.rule({verdict:'escalate',
     attentionReason:'review-escalated', gate, detail, actor, meta})`, then raises the
     carrier and settles the book `ruled`. A carrier refusal keeps the book row in
     `verdict` (so the next pass retries) and records `refused`, never settles it.
   - `ReviewRunOutcome` gains `'escalated'` (the verdict was ruled through the review path
     but the review became a human escalation); `ReviewRunRecord` gains
     `escalation?: 'raised'|'deferred'|'unavailable'|'skipped'`; `ReviewRunStats` gains
     `escalated`, `escalationDeferred`. The ring stays the in-memory surface; the durable
     evidence is the artifact/audit/decision (the same argument integration-attention.ts:12-22
     makes).
7. **Production wiring is internal to the application composition.** `app.ts` builds
   `reviewEscalation` beside the runner (it needs the controller store, the clock and the
   leadership epoch only) and passes it as `escalation`; no new `index.ts` option. The
   existing tick/activation/`resumeAdmission` calls of `reviewRunner.reconcile` become the
   recovery pass for free. `packages/controller/src/index.ts` exports the new module and
   types. The board projection is **not** changed: the task state alone puts the card in the
   attention lane today; producing `BoardTaskFacts.attention` for these reasons is T10
   (`board-read.ts` facts) and T08-A (capabilities), recorded as a limit.

## Ordering and idempotency (crash matrix)

| Crash point | Durable state | Next pass |
|---|---|---|
| before book `settle(failed)` | row under way | runner re-runs it as today |
| after `settle(failed)`, before queue escalation | `review_run=failed`, `review_claim=reviewing` | sweep: `escalateUnresolvedReview` + carrier |
| after queue escalation, before carrier | `review_claim=escalated`, task `needs-attention` | sweep: carrier only (content-addressed) |
| after carrier, before anything else | attention artifact+audit (+decision) written | sweep replays to the same marker; no duplicate |
| `escalate` verdict: after `launch.rule`, before carrier | `review_run=verdict`, claim `escalated` | `rule()` sees `escalated`, raises carrier, settles `ruled` |
| `escalate` verdict: after carrier, before `settle(ruled)` | `review_run=verdict` | same as above: no duplicate decision, settles `ruled` |
| carrier refused (store/lease) | `review_run=verdict` or `failed`, claim escalated/reviewing | `held`/sweep retries; nothing is lost |

Deterministic identities: `review-attention-<32hex>`, `audit-review-attention-<32hex>`,
`review-gate-<32hex>` and the decision operation `review-escalate-<32hex>`, all derived from
`reviewId` (+ reason salt), all within the 64-char budget (R-84).

## Acceptance (tests of this slice)

Unit/integration (real SQLite, real queue or fakes where the seam is the queue):

1. A terminal reviewer failure → `review_run=failed`, review `escalated`, task
   `needs-attention` with `review-failed`, exactly one attention artifact + audit row, no
   `HumanDecision`; a second sweep adds nothing.
2. An `escalate` verdict → review `escalated`, task `needs-attention` with
   `review-escalated`, exactly one attention record and exactly one pending decision with
   the reviewer's gate, choices `proceed|rework`, bindings task/attempt/reviewed head; a
   replay of the same verdict adds nothing.
3. A retryable failure (`ADAPTER_UNAVAILABLE`, unbound session) is reopened, not escalated.
4. Crash healing: `failed` row + claim `reviewing` → sweep escalates; claim `escalated` +
   no carrier → sweep raises; both replay without duplicates; a non-leader carrier writes
   nothing (`LEASE_LOST`) and the next leader pass completes it.
5. An already approved review with a failed run is not escalated (approve catch-up branch
   or `skipped`, never `TASK_CONFLICT`-wedged).
6. Negative controls: without the carrier the terminal failure keeps the pre-D2b behaviour
   (recorded `unavailable`); a sweep with the escalation command disabled fails the test.
7. Composed acceptance (`createMyWorkApplication`, real SQLite, fake model sessions, real
   reviewer verdict tool): worker run commits → review admission → autonomous reviewer
   (fake session) states `reject` → successor attempt → second review states `approve` →
   T05-D2a integration gate files a human decision → operator approves → land → gates →
   `done`; then, in the same composed suite, a reviewer session that dies without a verdict
   → durable `review-failed` attention (no integration), and a reviewer `escalate` → pending
   `review-escalated` decision (no integration), each replayed across a restart without a
   second decision or a second attention record.
8. Mutations (each must make a targeted test fail, restored byte-identical afterwards):
   (a) failure escalation removed → test 1/7 fails; (b) decision filed for a failed run →
   test 1 fails; (c) escalate verdict not escalated → test 2/7 fails; (d) decision id not
   deterministic → replay creates a second decision; (e) sweep not run on reconcile → crash
   healing test fails.

## Limits (recorded for T08/T10)

- The decision answer is **recorded** here and consumed by T08; no delivery, no live-session
  steering, no GUI inbox control, no CLI.
- `review-failed` has no `HumanDecision` (interpretation under decision 3); its resolution is
  T08 `task.resolve-attention` with the durable escalation as evidence.
- The board card still shows only the lane by task state: durable reason/capabilities
  reach the UI in T08-A/T10 (`BoardTaskFacts.attention` producer).
- The sweep re-raises idempotently on every pass for rows whose `review_run` has no
  escalation marker column; the cost is bounded (16/pass) and the artifacts are
  content-addressed. A retention/cleanup marker belongs to T17.
- The escalation deadline is a constant (24h), not a per-workspace declaration (T05-A
  style policy later).
- No live DSH profile, no credentialed canary, no browser: the fake model substitutes only
  the provider answers; the full local gate runs with TEMP/TMP outside the repository (the
  environment fact of the previous slices).

## Addendum after review (2026-11-06)

The slice was reviewed independently; the delivery report is `stage5-t05d2b-2026-11-05.md`.
Four review findings were applied after that report, and this addendum supersedes the
statements below that no longer hold:

1. **Durable escalation acknowledgement and fair rotation (review P1).** Decision 6 bullet 1
   (`state='failed' … ordered by updated_at`, no migration) and the limits bullet "the sweep
   re-raises idempotently on every pass … retention/cleanup marker belongs to T17" are
   superseded. The book now gets its own allocated migration, **`review-run-escalation`**
   (journal name and allocator key, allocated **after** `review-run`), which adds
   `escalated_at INTEGER` and `escalation_attempted_at INTEGER` to the STRICT `review_run`
   table with `ALTER TABLE … ADD COLUMN` (no rebuild). `failedPendingEscalation` filters
   `escalated_at IS NULL`, keeps the NULL-safe terminal-vs-retryable predicate and orders by
   `COALESCE(escalation_attempted_at, 0), updated_at, review_id`; `markEscalated` (CAS on
   `failed AND escalated_at IS NULL`, stamps both columns) retires a completed or terminal
   row, and `markEscalationAttempt` rotates a failed attempt behind the untouched rows.
   Consequently the bounded window (still 16/pass) can never be monopolised by old rows: a
   17th+ terminal failure is eventually escalated, and a restart re-raises nothing.
   Retention/cleanup of the acknowledged rows remains T17 work.
2. **A terminal failure before the claim is no longer stranded (review MAJOR).** The failure
   sweep previously skipped a still-`queued` review, while the failed `review_run` row makes
   every later admission a `duplicate` and the book reopens only retryable unbound failures —
   so a `claimReview` refusal (`SECURITY_DENIED`, `TASK_CONFLICT`) left the review queued and
   its task in `awaiting-review` with no durable attention. `escalateUnresolvedReview` now
   walks a `queued` review through a documented **trusted pre-claim walk**: it records the
   failed run's reviewer (`expectedReviewerId`, required for this path) as the holder, applies
   `queued → claimed → reviewing → escalated`, moves the task to `needs-attention` and writes
   the gate-less `review-failed` `AttentionRequest`. The walk grants no verdict, approval or
   session permission — only the escalation the reviewer's failure owes a human — and the
   sweep calls it for `queued` rows instead of skipping them.
3. **Revision CAS on the unresolved escalation (review MINOR).** `escalateUnresolvedReview`
   extends `ReviewRevisionCommand`, so it now refuses `STALE_REVISION` when the read claim's
   revision differs from `command.expectedRevision`, before any walk or task move (the sweep
   passes the revision it just read, so the main path is unchanged).
4. **The lease fence is the carrier's, stated honestly (review MINOR).** The item-4c test was
   narrowed to what is true: only the carrier is lease-fenced, so a non-leader sweep leaves
   the queue half (review `escalated`, task `needs-attention`) durable and writes no durable
   attention/decision until a leader completes the carrier. The queue write is not
   lease-fenced in T05-D2b.
5. **P2 unknown-terminal limit, explicit.** A reviewer run kept alive by an unreadable end
   (`state-unknown` on a bound session) settles `failed`/`NO_VERDICT` and is escalated by
   T05-D2b; the human resolves it, and the same session's late verdict cannot be recorded
   (T05-D1's fail-closed decision 9/10). This is pinned by a test and is not a D2b behaviour
   change.
6. **Mutation evidence.** The original controls 8a–8e plus a new marker-dropping control
   (without `escalated_at IS NULL` the starvation/duplicate check fails) were re-run at source
   level without a build; the driver, probe and table live under `.tmp/t05d2b-mutations/`
   (`mutation-table.json`), and the suite evidence is in
   `tests/review-escalation.test.mjs` / `tests/review-run.test.mjs`.
