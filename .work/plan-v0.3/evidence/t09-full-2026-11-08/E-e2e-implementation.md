# T09 full — Slice E (six-type headless E2E matrix + plan-scoped review admission): implementation evidence

- **Card:** shared task `task-5`; slice E of `.work/plan-v0.3/28-FULL-T09-2026-11-08.md` (§"Срез E", E1–E2), plus a Lead-approved scope extension on `packages/execution/src/review-queue.ts` (recorded as a deviation below).
- **Mode:** execute (author). This report is a claim to be reviewed; it issues no acceptance and no `PASS`.
- **Status:** `READY_FOR_REVIEW` — review findings F1–F12 addressed in the fix round (§8); final evidence on the frozen rebuilt tree: matrix **12/12**, review-queue relaxation **8/8** (incl. its `git-merge` negative control and the replay `gates: []` assertion), D-owned pins **80/80** (app-store/instance-migration/model-request/human-decision), anchor suites **14/14** (scheduler-events + integration-ledger), workspace build exit 0.
- **Review:** independent read-only review `E-review.md` returned PASS WITH FINDINGS (F1 MAJOR + F2–F12 MINOR/NIT). All E-owned items are fixed in `tests/work-types-e2e.test.mjs`, `tests/review-queue.test.mjs` and this report only; D's files untouched.

## 1. Baseline / dependency gate

- **Baseline commit:** `67f1c23` (branch `stage5/board-surface`). During this slice the Lead committed slice A as `b04d165` ("feat(contracts,core): plan the six work types and name the publish/acceptance seams"); the rest of A+B+C+D and this slice remain uncommitted in the shared working tree.
- **Dependencies:** A (contracts/core plans + publish vocabulary), B (durable `attempt.work_type`), C (work-acceptance producer + `artifact_publish` ledger + publish runtime), D (integrator strategy dispatch + composition wiring + four allocator-tail migrations + pins). D's landing was verified final for sources (latest `packages/**` edit ~03:20, workspace build green); D confirmed no in-flight source edits before the evidence run.
- **Concurrency:** every build/test batch in this report ran under the cross-agent gate lock (`node .tmp/gate-lock.mjs acquire --owner impl-e2e`); the authoritative batches held the lock for the whole mutate→build→test sequence. Two concurrency facts are stated rather than hidden: (a) one combined invocation (`tests/integration-ledger.test.mjs tests/scheduler-events.test.mjs`) reported 14 tests = 10 `scheduler-events` + 4 `integration-ledger` — the ledger suite passed and the scheduler anchor failed; both were re-run separately after D's anchor fix and are green; (b) during the **first E-fix round** D edited `packages/execution/src/integrator.ts` (F1 seam compensation) while this slice held the gate lock, so that build captured D's in-flight intermediate and my matrix failed with a production `ReferenceError` (`TDZ: publication before initialization`), not with an E assertion. Everyone was notified; the **final** fix-round batch (§8) ran on the frozen, rebuilt tree (sources unchanged after `integrator.ts` 04:26 rebuild) and is green.

## 2. What was done (E1–E2)

### E1 — `tests/work-types-e2e.test.mjs` (new file, one writer, 12 tests)

**Harness.** Scratch `DSH_HOME` guard **before** the controller import (`tests/lib/tmp-home.mjs`); the production composition `createMyWorkApplication` over real SQLite; a real task-graph state machine (`graphFixture`) that judges every transition against `core.canTransitionTask` and binds attempts; the deployment's fake Git (head/patch table) and a committing fake session; the production `attemptContext` port over a canon `resolveWorkspaceConfig` resolution; real short-lived Node gate processes for the `code` plan; the production publication/acceptance/finish-criteria seams (not injected); an evidence witness that classifies the run's own artifact refs, requires snapshot+report, writes the deployment's `diff`/`checkpoint`, and (for a non-Git plan) takes the reviewed head from the durable worktree binding instead of a gate verdict.

**Six scenarios, one per `contracts.WORK_TYPES`, plus an exhaustiveness test** that the matrix keys are exactly the six and that each row's integration/acceptance/publication kind is `FINISH_CRITERIA`/`resolveWorkTypePlan`/`deliverableKindFor`'s own answer:

| work type | plan integration | delivered publication | acceptance | assertions |
| --- | --- | --- | --- | --- |
| `code` | `git-merge` (ledger `merge-no-ff`) | none (Git merge) | existing integration approval | worker gates stored, review admitted with the passing set, integrate → done, commit/landed head non-null, no publication, no work-acceptance row, replay creates no second commit/done edge |
| `research` | `artifact-publish` | `worker-report` (integration's own row) | `work-acceptance` answered | attempt.work_type, zero gate-result rows, publication version 1 bound to the attempt's real report hash, pending → answer → done, replay publishes nothing twice |
| `analysis` | `artifact-publish` | `worker-report` | answered | as research, plus the publication keeps the report's stored media type |
| `document` | `artifact-publish` | operator-published `design-doc`; exactly one `artifact_publish` row bound to that stored artifact (id + hash) | answered | real design-doc payload in the evidence store (title/body/owner actor), operator publish version 1, the single task publication row's `artifact_id`/`content_hash` equal the deliverable source artifact's; honest note: the integrator's internal `publishDeliverable` invocation is proven at the seam by D's `tests/integration-nongit.test.mjs` recording-publication loop (§6), not observed here |
| `manual` | `manual-receipt` | operator-published `manual-receipt`; same single-row binding assertion | answered | real attested checklist artifact, same binding assertion and the same stated limitation |
| `non-git-ops` | `none` | none | answered | zero publications, evidence+acceptance criteria close the task |

Per-type durable assertions: `attempt.work_type` equals the card's type; real artifact kinds in the store (worker report, context snapshot, review verdict, plus the type's required evidence); `artifact_publish` version/hash/actor (owner) where the strategy publishes; exactly one `human_decision` of gate `work-acceptance`, `answered`; `integration_operation` ends `done` with the plan's strategy and NULL Git columns for non-Git; the graph journal ends with exactly one `integrating->done`; and the non-Git integration makes **no** Git call (byte-identical fake-Git call log before/after; no commit/land/gate), while the `code` integration keeps its Git path.

**Refusal half of the matrix (all green):**

1. **Pending acceptance is a non-terminal success**: integrate returns `ok`, state `landed`, `acceptance.state==='pending'`, task stays `integrating`, no `done`; a retried finalize re-reads the same question (one decision, no move, no revision bump).
2. **Expired acceptance**: after a fake-clock jump past the declared 24 h deadline, finalize returns the existing typed `FINISH_CRITERIA_UNMET` with `humanAcceptance.observed==='expired'`; the late answer is refused `GATE_EXPIRED`; focus uses a 48 h lease so the clock jump does not also lapse the controller lease.
3. **Forged/foreign answer**: an actor inside the answer command body is `CONTRACT_MISMATCH` (the actor is the server's); answering from a foreign workspace is `SECURITY_DENIED`; the question stays `pending`.
4. **Missing required artifact**: a **synthetic post-crash-shaped** landed `none`-strategy ledger row with an answered acceptance but no worker report is finalized through the application's own verb → `FINISH_CRITERIA_UNMET` naming `worker-report`, task stays `integrating`, no done edge. The rows are synthetic, not a byte-for-byte crash snapshot: the review claim's `evidence`/`verdict`/`approval` JSON columns are NULL (a real approved claim would carry the queue's JSON documents; the completion path maps only the claim's scalar columns and re-reads the evidence store and durable decision instead), while the ledger row's `graph_revision` is NULL exactly as a genuinely landed row is (that column is written by the finalize's own done transition). §6 states this precisely; the completion checks are the real production ones.
5. **Wrong integration mode**: `app.integration.integrate({strategy:'merge-no-ff'})` on a real `research` card is the typed `CAPABILITY_UNSUPPORTED` with `details.reason==='integration-mode-mismatch'`, and the refusal creates no ledger row, publication, acceptance question, Git call or graph move.
6. **Replay/no double publish**: a second finalize replays the same outcome, keeps one publication row and its version/hash, one done edge, no Git call.

### E2 — pins (D/C-owned, verified read-only)

Pins are owned by other slices (`scripts/smoke.mjs`, `tests/app-store.test.mjs`, `tests/model-request.test.mjs`, `tests/instance-migration.test.mjs` — D; the `scheduler-events.ts` line anchor — D; `tests/human-decision.test.mjs` — C/D). This slice verified them **read-only** and reported mismatches instead of editing them:

- `scripts/smoke.mjs`: `MYWORK_DATABASE_MIGRATIONS.length + 29` and `slice(-29)` ending with `attempt-work-type, work-acceptance-gate, artifact-publish, integration-work-types` — structurally correct.
- `tests/app-store.test.mjs`: 29 keys / 29 versions / `slice(-29)` same tail — suite green.
- `tests/model-request.test.mjs`: `slice(-15)` tail with the four new names — suite green.
- `tests/instance-migration.test.mjs`: `without` set gained the four (21 → 25), `deployed.length === full.length - 25`, upgraded `integration_operation` admits `artifact-publish` — suite green.
- `tests/human-decision.test.mjs` (E2's gate pin): the frozen first-migration `HUMAN_GATE_CHECK` is kept distinct from the effective `HUMAN_GATE_ACCEPTANCE_CHECK`, and the journal version is the allocator's — suite green **18/18**, no weakening (it is C/D-owned; verified here read-only).
- **`tests/scheduler-events.test.mjs`: was RED (13/14), D-owned cross-slice pin; fixed by D and verified green here.** Slice B moved `packages/controller/src/attempt-launch.ts`; the inventory in `packages/controller/src/scheduler-events.ts` still anchored `agent.idle` at `:122` and `agent.failed` at `:123`. The event literals live in code at `attempt-launch.ts:135` (`completed: 'agent.idle'`) and `:136` (`failed: 'agent.failed'`). This slice reported the exact fix (did not edit D's file); D corrected the two anchors and rebuilt. Final fix-round evidence (frozen rebuilt tree): `tests/scheduler-events.test.mjs` **exit 0, 10/10 pass**; `tests/integration-ledger.test.mjs` **4/4 pass**; `dependency.closed` (`integration.ts:145`), `review.requested`/`review.rejected` anchors pass and `tests/integration-composition`/`integration-production` are green.

### Scope extension (Lead-approved) — plan-scoped review admission in `packages/execution/src/review-queue.ts`

- **Rule:** `requestReview` reads the durable `attempt.work_type` (absent/`NULL` ⇒ `code`, the documented back-compat), resolves `resolveWorkTypePlan`, and runs the unchanged strict §19 gate-results admission **only** for the `git-merge` plan. The five non-Git plans are admitted on their evidence package with `gates: []` — legal per `ReviewEvidenceInput` — because their worker runs no workspace gates by design (`worker.ts`'s `gateVerdictsFor`: their verification is their own required evidence plus the work-acceptance decision) and the strict rule would otherwise refuse every non-Git review, making the whole non-Git completion path unreachable. Nothing else about admission changes: head/diff binding, reviewer identity, verdict rules and the evidence package are untouched.
- **Negative control:** an explicit `code` plan **and** an absent/`NULL` (legacy) plan still refuse a gate-less review with `TASK_CONFLICT` / `details.refusal==='REVIEW_GATES_MISSING'` and write no review row; an explicit `code` review with a passing set still admits and reports it. The relaxation is plan-scoped and cannot leak to `code`.
- **Tests:** `tests/review-queue.test.mjs` harness now allocates the `attempt-work-type` migration at the allocator tail (no literal version) and lets a fixture state the attempt's plan / omit the gate-result; two new tests cover the five non-Git admissions and the strict code controls. Suite green 8/8.
- The composed matrix exercises this path end-to-end: worker → review queued → approved → non-Git integrate.

## 3. Commands and exit codes (authoritative evidence run, gate lock held)

Environment: pinned Node `v24.22.1` on `PATH`, `TEMP/TMP` set, `npm_execpath` = pnpm JS entry.

| # | Command | Exit | Result |
| --- | --- | --- | --- |
| 1 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` | **0** | full workspace build from the final sources |
| 2 | `node scripts/run-tests.mjs tests/work-types-e2e.test.mjs` | **0** | tests **12**, pass **12**, fail 0, cancelled 0, skipped 0 (21 440 ms) |
| 3 | `node scripts/run-tests.mjs tests/app-store.test.mjs tests/instance-migration.test.mjs tests/model-request.test.mjs` | **0** | tests **62**, pass **62**, fail 0 (71 887 ms) |
| 3b | `node scripts/run-tests.mjs tests/human-decision.test.mjs` — E2's gate pin, verified read-only | **0** | tests **18**, pass **18**, fail 0 (± in the fix-round batch as part of **80/80** incl. 3+7+52+18) |
| 4 | `node scripts/run-tests.mjs tests/review-queue.test.mjs tests/review-production.test.mjs tests/integration-composition.test.mjs tests/integration-production.test.mjs tests/stage4-gate.test.mjs` | **0** | tests **62**, pass **62**, fail 0 (37 098 ms) — relaxation + negative control + both `integration.ts:145` anchor suites |
| 5 | `node scripts/run-tests.mjs tests/work-types-e2e.test.mjs` — **re-run on D's final rebuilt lib** (`packages/controller/lib/index.js` 03:45:38, after the scheduler-events anchor fix) | **0** | tests **12**, pass **12**, fail 0 (22 373 ms) |
| 6 | `node scripts/run-tests.mjs tests/scheduler-events.test.mjs` — same final lib | **0** | tests **10**, pass **10**, fail 0 (273 ms) — the previously red anchor pin, now green |
| 7 | `node scripts/run-tests.mjs tests/integration-ledger.test.mjs` — same final lib | **0** | tests **4**, pass **4**, fail 0 (246 ms) |
| 8 | earlier combined run `tests/integration-ledger.test.mjs tests/scheduler-events.test.mjs` (pre-anchor-fix lib) | 1 | 14 tests = 10 scheduler + 4 ledger; the 4 ledger passed, the 1 stale scheduler anchor failed (fixed by D, re-verified in rows 5–7) |

Not run by this slice (by design): the full `node … check` gate belongs to the Lead; `tests/integration-nongit.test.mjs` and D's other batches belong to slice D; the live-profile/GUI/HTTP surfaces are out of scope. D's own post-fix batches (`scheduler-events + work-finish + integration-ledger` 43/43, `operator-stop + task-stop` 24/24, `integration-production + integration-gate-continuation + stage4-gate` green) are D's evidence, not re-claimed here.

## 4. Evidence excerpts

```
# work-types-e2e.test.mjs (12/12)
✔ the matrix covers exactly the six ADR028 work types, with each type's declared plan
✔ code: the unchanged Git-merge path runs worker → approved review → integrate → done
✔ research (artifact-publish): the worker report is published, the acceptance answered, and the task is done
✔ analysis (artifact-publish): the same publication path, with analysis's own plan row
✔ document (artifact-publish): the operator-published design document is the delivered publication
✔ manual (manual-receipt): the operator-receipt evidence is the delivered publication
✔ non-git-ops (none): the integration publishes nothing and the acceptance alone closes the work
✔ an unanswered acceptance blocks done: the integration outcome is non-terminal and the task is not moved
✔ an expired acceptance is the typed FINISH_CRITERIA_UNMET refusal, and the late answer is refused
✔ a foreign or forged answer to the acceptance is refused, and the question stays pending
✔ a missing required artifact keeps done unreachable with FINISH_CRITERIA_UNMET at finalize
✔ a Git landing mode requested for a non-Git plan is a typed CAPABILITY_UNSUPPORTED refusal
ℹ tests 12 / pass 12 / fail 0
```

```
# review-queue.test.mjs (8/8, the Lead-approved relaxation and its controls)
✔ a non-Git plan is admitted with zero gate-result evidence and the review carries no gates
✔ the strict gate admission is byte-identical for the git-merge plan, so the relaxation cannot leak to code
```

```
# fix-round authoritative batch on the frozen rebuilt tree (source integrator.ts 04:26:46/controller lib 04:27:05)
FIX2-BUILD-EXIT 0
# work-types-e2e.test.mjs: tests 12 / pass 12 / fail 0 (21 720 ms)
# review-queue.test.mjs: tests 8 / pass 8 / fail 0 (777 ms)
# pins: app-store + instance-migration + model-request + human-decision: tests 80 / pass 80 / fail 0 (71 651 ms)
# anchors: scheduler-events + integration-ledger: tests 14 / pass 14 / fail 0 (422 ms)
# full excerpts with the 12 test names are in the unchanged block above; the fix-round additions are listed in §8.
```

**Source fingerprints (`git hash-object`, final working tree after the E-review fix round; HEAD = `b04d16525fdff3890e048e642f69d990a8a1be18`, baseline `67f1c23`):**

| file | blob |
| --- | --- |
| `tests/work-types-e2e.test.mjs` | `790cfbaefe4c990c44a4c2b18943878c7ad1fc40` |
| `packages/execution/src/review-queue.ts` | `76cfa161794a87e84868d39a3c030a1f1e838faa` |
| `tests/review-queue.test.mjs` | `a39d2b7761e23ab3910c728bf6dd12c6d5911ee0` |
| `packages/controller/src/app.ts` (D) | `8b40ad0fdebb1234998313a1958356e5c54039d7` |
| `packages/controller/src/integration.ts` (D) | `d142cffd7efae68ad4b0998b9f1921ba3b457991` |
| `packages/execution/src/integrator.ts` (D, final after F1 seam compensation) | `feaea918987c69d08565af60df9ae22befafc891` |
| `packages/execution/src/integration-schema.ts` (D) | `fe866168c43918cfd78aa552b1ab07e8fb466b8f` |
| `packages/controller/src/integration-strategies-schema.ts` (D) | `1b44467566bfd4f75404938fc2cd5f616d0faa9a` |
| `packages/controller/src/publish.ts` (C) | `514c173b1c36cf4cd1ad4838e31a7c31721c8e91` |
| `packages/controller/src/work-acceptance.ts` (C) | `ec0536753129ed5429949d7a16296b6779cc14ae` |
| `packages/core/src/worktype-plan.ts` (A) | `5aca65f514ad808404c1e744c6438741d618962e` |

The E-review recorded the pre-fix E hashes (`1b2ffd92…`, `49c57570…`); they changed only by the fix-round edits listed in §8, and `review-queue.ts` is unchanged at `76cfa161…`.

## 5. Deviations and decisions the reviewer should target

1. **Review admission is plan-scoped (Lead-approved scope extension, `packages/execution/src/review-queue.ts`).** The durable `attempt.work_type` is the only input; `git-merge` keeps the strict §19 gate-result requirement byte-identically, absent/`NULL` means `code`, and non-Git plans are admitted on their evidence package with `gates: []`. Reviewer target: is reading the durable plan (not mutable task metadata) the right authority at review admission, and does the negative control prove no leak to the code path?
2. **`document`/`manual` evidence is published by the operator through `app.publishEvidence` before `integrate`**, as plan E1 states. **Stated limitation (E-review F1):** this matrix proves the *ledger side* — exactly one `artifact_publish` row for the task, bound to exactly the deliverable's stored artifact id + hash (version 1) — but it cannot observe the integrator's internal `publishDeliverable` invocation without monkeypatching production modules (deliberately not done); "the integration reused the operator's publication" and "the integration skipped publishing" are indistinguishable from the ledger alone. The internal call is proven at the integrator seam by D's recording-publication tests: `tests/integration-nongit.test.mjs:145-192` — per-strategy loop (test declared at `:151`, `the "<strategy>" plan calls publishDeliverable exactly once, completes, and makes no Git call`) over research/analysis/document/manual, asserting `publication.calls.length===1`, `published.op==='publishDeliverable'`, `published.operationId===` the integration operation, and the deliverable `kind`; plus the `none`-plan zero-call test at `:193-220` (`publication.calls.length===0`) and the idempotent-retry test (two calls on the finalize re-publish). Reviewer target: whether the matrix's single-row binding assertion plus the named seam proof is an honest division of evidence.
3. **The `code` scenario keeps the existing integration-approval route with the deployment's allow-all test double** (as `tests/stage4-gate.test.mjs` does), while the five non-Git types use the production `work-acceptance` decision through the operator inbox/answer surface. The code test additionally reads the queued `review_claim.evidence` and asserts the admitted gate refs are exactly the two attempt-scoped `gate-result` artifacts (F12). Reviewer target: whether that split is the "unchanged regression path" the plan asks for, and whether any approval decision/row leaks into the non-Git path (asserted absent).
4. **Two refusals are driven over crafted durable state** (missing-artifact `FINISH_CRITERIA_UNMET`; a seeded landed ledger row + attempt + approved review claim + answered acceptance filed through the operator command). **Stated limitation (E-review F3):** these are synthetic post-crash-shaped rows, not a byte-for-byte crash snapshot — the review claim's `evidence`/`verdict`/`approval` JSON columns are NULL (the completion path never reads them; `rowToClaim` maps scalars and the checks re-read the evidence store/decision) and `graph_revision` is NULL exactly as a genuinely landed row is. Artifacts are immutable and the composed pipeline cannot produce a finished attempt without its required evidence, so this is the only honest way to reach that finalize; the completion checks are the real ones. Reviewer target: whether the seed's absent fields are precisely documented and cannot mask a weakened check.
5. **All six types run the one `isolated-session` execution plan (plan 28 §2), so the fake session commits in every scenario.** What the matrix pins as absent for non-Git types is the **integration's** Git effect (no commit/merge/gates, byte-identical fake-Git log) — the attempt's session commit is the accepted execution runtime, not a fictitious integration commit. Reviewer target: whether that matches the stated boundary (named remainder: real no-worktree execution).
6. **The evidence witness writes the `diff` artifact for the review** (`kind='diff'` has no producer in `packages/**`, `R-74`); for non-Git plans the reviewed head comes from the durable worktree binding because no gate verdict exists. Reviewer target: whether the review still speaks about a real head/diff (it does: the durable session commit and the fake Git's diff hash) rather than a fixture masquerading as evidence.

## 6. Boundaries / limitations stated honestly

- No live session/model is composed (`attemptRuntime` off); the session is the committing fake, the `code` gates are real short-lived Node processes, and the Git is a table-backed fake.
- The composed matrix drives `app.integration.integrate`/`finalize` directly for the acceptance path; the **continuation tick's** non-Git resume is D's unit-level claim (`tests/integration-nongit.test.mjs`), not re-proven here beyond the integrate/finalize replay assertions. The operator answers go through `app.humanDecisions` (the same command the HTTP route binds) with the server-established owner actor — no store write stands in for a human.
- `non-git-ops` still runs the isolated-session plan; no-worktree/no-session execution and a non-diff review path are named remainders (plan 28 §2/§9).
- The full `check` gate was not run by this slice (Lead's final gate). Pins are other slices' files; this slice verified them read-only and reported mismatches instead of editing them. `tests/scheduler-events.test.mjs` was red on the pre-fix tree (stale `attempt-launch.ts:122/123` inventory anchors), was reported with the exact fix, and is **green (10/10, exit 0)** on the final frozen tree after D's anchor correction; nothing is outstanding there.
- **Stale-approval refusal (plan E1 wording) is a stated boundary, not an E test (E-review F6).** The five non-Git plans are `humanAcceptance: 'always'` and deliberately do **not** read or file the existing integration approval, so there is no non-Git approval to go stale; their human gate is the `work-acceptance` decision, whose revision/epoch CAS and answered/expired/late-answer refusals are covered by `tests/human-decision.test.mjs` and `tests/work-acceptance.test.mjs` (C), and whose expiry is exercised here. The code path's stale-approval refusal (review bound to a moved head/diff, approval bound to another artifact) is covered by the Git-path suites (`tests/integration-gate-continuation.test.mjs`, `tests/integration-resume.test.mjs`, `tests/review-production.test.mjs`). E does not invent a non-Git stale-approval scenario because the production path has no such gate; this is the honest reading of plan 28 §E1's sentence.
- **The integrator's internal `publishDeliverable` invocation is not observed by this suite** (E-review F1): the matrix proves one task publication row bound to the deliverable's artifact id/hash; the call itself is proven by D's recording-publication seam tests (§5.2). Stated rather than claimed.
- **The missing-artifact refusal row is synthetic post-crash-shaped** (E-review F3): review-claim `evidence`/`verdict`/`approval` JSON are NULL (never read by the completion path), `graph_revision` NULL is the real landed shape; the refusal is produced by the production finish-criteria provider over the real evidence store and an acceptance answered through the operator command (§2.4, §5.4).
- **Cancelled acceptance** is not an E arm (E covers pending/answered/expired per plan 28 §E1). D's reviewed fix makes a *cancelled* acceptance project `none` ⇒ `FINISH_CRITERIA_UNMET`, never a silent waiting success; that semantics and the approval-cancelled Git path are covered by D's `tests/integration-nongit.test.mjs` and the Git-path suites respectively.
- Verification-name semantics are not machine-evaluated in this build (plan 28 decision 8): the matrix proves the required **artifact kinds** and the acceptance, not an 11-name verification evaluator.

## 7. Reviewer risk targets (what is most likely to be wrong)

1. `packages/execution/src/review-queue.ts` `requestReview` plan dispatch — the only production behaviour change of this slice; check the plan read is inside the existing store/transaction shape, that `gates: []` is returned on both fresh and idempotent-replay outcomes, and that `code`/absent plans still take the original path untouched.
2. `tests/work-types-e2e.test.mjs` evidence witness — it writes `diff`/`checkpoint` and derives the non-Git reviewed head from `attempt_worktree.head_sha`; check the review admission still requires real head/diff agreement (it does; `app.reviewPath.rule` re-reads the checkout through the Git port).
3. The `research`/`analysis` publication assertions filter the attempt-scoped `worker-report` row — the claim saga also files audit documents under the `worker-report` kind **without** task/attempt scope, which is why the naive first read was the wrong row; check the filter is the right discriminator rather than a way to hide a mismatch (it asserts the publication's artifact id + hash equal the attempt-scoped report's).
4. The seeded-state refusal test — check it does not weaken the checks: the missing-artifact finalize uses the production finish-criteria provider over the real store, the acceptance was answered through the operator command, and §5.4/§6 state exactly which review-claim JSON columns are synthetic; the wrong-mode test runs against a real composed research card and now also asserts an unchanged fake-Git call log, no ledger row, no publication and no question.
5. The acceptance-expiry test uses a 48 h lease — check this is a fixture necessity (the declared 24 h deadline must pass on the fake clock) and not a weakening of the lease checks; the pending/expired refusals come from the production ports.

## 8. Delta fixes (E-review)

Independent review `E-review.md` (report hash `36ac85…`, pre-fix file hashes) returned **PASS WITH FINDINGS**. Every E-owned finding was fixed in this slice's files only (`tests/work-types-e2e.test.mjs`, `tests/review-queue.test.mjs`, this report). D's files were not touched.

| finding | fix |
| --- | --- |
| **F1 MAJOR** — matrix proved only the operator's `artifact_publish` row | Matrix now asserts, for every publishing strategy, **exactly one** `artifact_publish` row per task bound to the deliverable source artifact's `artifact_id` **and** `content_hash` (`document`/`manual`: the operator's stored artifact; `research`/`analysis`: the attempt-scoped worker report). A comment states plainly that the integrator's internal `publishDeliverable` call cannot be observed without monkeypatching and names D's recording-publication seam tests as the proof; the limitation is documented in §5.2 and §6 rather than claimed as a matrix assertion. |
| **F2** wrong-mode test claimed "no Git call" without measuring it | The test now snapshots `pieces.git.calls` before `app.integration.integrate({strategy:'merge-no-ff'})` and asserts an unchanged call log, plus an unchanged publication ledger. |
| **F3** "seeded crash state" wording | Seed docblocks and §2.4/§5.4/§6 now say **synthetic post-crash-shaped rows**: review-claim `evidence`/`verdict`/`approval` JSON are NULL (never read by the completion path, which maps scalars and re-reads the evidence store/decision), `graph_revision` NULL is the real landed shape; why the refusal is still load-bearing is stated. |
| **F4** report self-contradiction on `scheduler-events` | The stale "remains red" bullet is gone; §2/E2/§3/§6 state it was red pre-fix, reported with the exact fix, and is green (10/10) on the final rebuilt tree. |
| **F5** replay branch did not assert `gates: []` | `tests/review-queue.test.mjs` now asserts `retry.value.gates` deep-equals `[]` on the idempotent-replay outcome too. |
| **F6** stale-approval refusal not exercised | Stated as an explicit boundary in §6: non-Git plans have no integration approval (their gate is the work acceptance), so there is no non-Git stale approval; the code path's stale-approval refusals are covered by the Git-path suites, and the acceptance's revision/epoch CAS by C/D decision suites. No test invented for a non-existent gate. |
| **F7** `human-decision` pin missing from E2 list | Added to §2/E2 and the command table; verified read-only **18/18 green** (frozen literal vs effective `HUMAN_GATE_ACCEPTANCE_CHECK`, allocator journal version). |
| **F8–F12 NITs** | F8: exactly-one `integration_operation` row asserted before every destructuring (and after the replay). F9: `document`/`manual` publication `content_hash`/`artifact_id` compared to the stored deliverable. F10: the answered decision asserts `answeredBy === {kind:'owner', id:'owner'}` on the returned record **and** in the durable decision document. F11: `gate-result` emptiness re-asserted after approval and after the integration, and the final artifact-kind set excludes `gate-result` for non-Git plans. F12: the `code` test reads the queued `review_claim.evidence` and asserts its admitted gate refs are exactly the two attempt-scoped `gate-result` artifacts. |

**Final authoritative batch (E-review fix round, frozen rebuilt tree).** During the first attempt D's F1-seam edit landed mid-build (tree race: TDZ `ReferenceError` in the bundled integrator from an intermediate `const publication` shadowing); the batch was discarded, D was notified and rebuilt, and the evidence below is from the **frozen** tree (integrator.ts `feaea918…`, no source edits after; D confirmed no edits while the lock was held).

| # | Command | Exit | Result |
| --- | --- | --- | --- |
| 9 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` | **0** | full workspace build from the frozen sources |
| 10 | `node scripts/run-tests.mjs tests/work-types-e2e.test.mjs` | **0** | tests **12**, pass **12**, fail 0, cancelled 0, skipped 0 (22 012 ms) |
| 11 | `node scripts/run-tests.mjs tests/review-queue.test.mjs` | **0** | tests **8**, pass **8**, fail 0 (796 ms) — relaxation, `git-merge` negative control, replay `gates: []` |
| 12 | `node scripts/run-tests.mjs tests/app-store.test.mjs tests/instance-migration.test.mjs tests/model-request.test.mjs tests/human-decision.test.mjs` | **0** | tests **80**, pass **80**, fail 0 (69 608 ms) — app-store 3 + instance-migration 7 + model-request 52 + human-decision 18 |
| 13 | `node scripts/run-tests.mjs tests/scheduler-events.test.mjs tests/integration-ledger.test.mjs` | **0** | tests **14**, pass **14**, fail 0 (400 ms) |

HEAD stayed `b04d16525fdff3890e048e642f69d990a8a1be18` throughout; the pre-fix E hashes `1b2ffd92…` (matrix) / `49c57570…` (review-queue tests) became `790cfbae…` / `a39d2b77…` by these edits only; `packages/execution/src/review-queue.ts` stayed `76cfa161…`.

**Status: READY_FOR_REVIEW** — E-fix round done; final frozen-tree evidence: build exit 0, matrix **12/12**, review-queue **8/8**, pins **80/80**, anchor suites **14/14**. No acceptance issued; no commit/push; plan/README untouched.
