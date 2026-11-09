# T09 full — Slice D (integrator dispatch + non-Git composition, acceptance/publication wiring): implementation evidence

**Status: READY_FOR_REVIEW (no acceptance issued; no commit, no push).**
Author: `impl-integration`. Slice D of plan 28 (`.work/plan-v0.3/28-FULL-T09-2026-11-08.md:53-66`).
Blueprint: `.tmp/t09-recon/r2-integration.md` (read in full), plus r1 §5-6, r4 §3-5, r5 §3-4 and the
A/B/C handoff sections. Review consumes this report plus the current tree; the tree is the artifact.

## 1. Baseline and dependency gate

- Repository `H:\Repo\DSH-MyWork`, branch `stage5/board-surface`, **HEAD `67f1c23`** (unchanged; no commit).
- The working tree carries the reviewed, uncommitted slices A+B+C plus this slice D (all uncommitted,
  as required for the campaign).
- Dependency gate: slice A (`contracts/src/worktype.ts`, `contracts/src/publish.ts`,
  `core/src/worktype-plan.ts`), slice B (`attempt.work_type` + launch/worker/resumeWaiting
  revalidation + `review-queue` successor inheritance), slice C (`work-acceptance` gate migration +
  producer, `artifact_publish` ledger + publish runtime, audit type) are present in the tree and were
  consumed as contracts, not re-implemented. Their review reports are in this directory
  (`A-core-implementation.md`, `B-exec-implementation.md`, `C-control-implementation.md`).
- Environment pinned as in plan 28 §Окружение (PowerShell, node v24.22.1, pnpm via `npm_execpath`).

## 2. What was done (D1–D4, final shape after the bridge fix)

### D1 — integrator strategy dispatch (`packages/execution/src/integrator.ts`)

One integrator, one ledger, one state machine; the **behaviour** dispatches on the plan
(ADR028: "меняется не state machine, а поведение интегратора").

- **Subject union** (`integrator.ts:302-402`): `IntegrationSubjectBase {taskId, attemptId,
  workspaceId, workType, integration}`; `GitIntegrationSubject` keeps the accepted Git fields
  (`targetPath, attemptPath, baseSha, headSha, diffHash, targetHeadSha`); the new
  `PublicationIntegrationSubject` carries only the durable plan (no checkout/base/head/diff) — the
  native shape is what stops the non-Git path from inventing a Git subject.
- **`admit`** (`integrator.ts:1342`): the accepted read order is kept (records.read → reviewOf →
  task), so the **13 guards stay byte-identical for `git-merge`**: guards 1-2 (work-type problem /
  plan refusal), 3 (task approved), 4 (revision), 5 (review approved), 6-10 (Git cleanliness /
  stable base / head / diff) are unchanged in order and semantics. Two additions:
  - guards 1-2 now call the **plan-aware** `workTypePlanRefusal` (the deprecated pre-plan bridge is
    no longer a consumer — see §7 D5); all six declared plans are runnable, so a declared non-Git
    type passes and dispatches;
  - a durable-vs-observed **plan revalidation** (`workTypePlanMismatch(attempt.workType, task.workType)`,
    `integrator.ts:1384`) after guard 2: a task whose plan moved after the claim is the typed
    `CAPABILITY_UNSUPPORTED / work-type-plan-mismatch`, never a silent dispatch.
  For a non-Git subject, guards 7-10 (Git reads) are **skipped** because there is no checkout or
  diff to re-derive; the review-approved invariant (guards 5 + binding) is not weakened — the honest
  replacement is documented on `PublicationIntegrationSubject` and enforced again at finalize
  (`requireApprovedReview`, state-only; the durable evidence the reviewer approved is read again by
  the publication and the T09 criteria).
- **Ledger row** (`integrator.ts:2620-2720`): `strategy` is the plan's integration strategy for a
  non-Git plan, and the **accepted command-level landing strategy** (`merge-no-ff`/`rebase`,
  unchanged default `DEFAULT_LANDING_STRATEGY`) for `git-merge`; a non-Git row records `null` for
  `base_sha`/`approved_head_sha`/`approved_diff_hash` (never a stand-in SHA). A command that names a
  Git landing strategy for a non-Git plan is refused **before any ledger row**:
  `CAPABILITY_UNSUPPORTED / integration-mode-mismatch` (`integrator.ts:2688`).
- **`resume` dispatch** (`integrator.ts:2187`): replay → recorded strategy → `resumeGit`
  (`:2207`, the accepted path unchanged) or `resumePublished` (`:2434`). The non-Git branch reads
  no Git subject, files no release approval, lands no commit and runs no gates; it re-verifies the
  durable plan/review and reaches the same `finalizeRow`.
- **`finalizeRow` dispatch** (`integrator.ts:1993`): replay → strategy → `finalizeGit` (`:2015`,
  the eight pre-T09 checks + T09 criteria unchanged, with the added plan-mismatch guard at the T09
  gate so a Git row can never finish a task whose plan publishes) or `finalizePublished` (`:2314`):
  1. review still approved (state-only; before any publication);
  2. `ensurePublished` (`:1255`): `publication.publishDeliverable({operationId, taskId, attemptId,
     workspaceId, kind: deliverableKindFor(plan.workType)})` for `artifact-publish`/`manual-receipt`;
     `none` publishes nothing. Then the state-guarded ledger advance `landing → landed`. The
     publication is idempotent by operation id (and the production port is content-idempotent), so a
     crash retry re-publishes to **the same record**; a refusal is recorded on the open row and
     returned typed.
  3. live attempts / open reviews (the accepted `is this result final?` checks);
  4. `ensureAcceptance` (`:1330`): `acceptance.request(taskId, attemptId, workType)` for `always`
     plans. **Pending ⇒ successful non-terminal outcome** (`state: 'landed'`, additive
     `acceptance` field, row open, task stays `integrating`, no `done` transition). `expired` falls
     through to the existing criteria gate and is refused `FINISH_CRITERIA_UNMET` (no new attention
     reason, no `needs-attention` move).
  5. the T09 criteria over `finishCriteria.factsFor`; then the revision-guarded `done` transition and
     state-guarded ledger advance, exactly as the Git path.
- **`IntegrationOutcome`** (`integrator.ts:643`): additive optional
  `acceptance?: WorkAcceptanceState` (present only on a non-Git run that reached its acceptance
  step); existing fields keep their names/shape, `strategy`/Git-binding fields widened to the ledger's
  nullable union. The Git path's outcome JSON is otherwise unchanged (no acceptance key).
- **Required deps** (`integrator.ts:696-760`): `acceptance: WorkAcceptancePort` and
  `publication: ArtifactPublishPort` are **required and asserted at wiring** exactly like
  `finishCriteria` (`assertAcceptancePort` `:933`, `assertPublicationPort` `:956`).
- **`resumeIntegration`** (T08-E recovery): a non-Git previous operation is refused
  `CAPABILITY_UNSUPPORTED / non-git-recovery-unsupported` (`integrator.ts:2554`) — the recovery
  journal is Git-shaped (stated boundary, not a silent Git path), and the ordinary continuation pass
  is what finishes a non-Git operation.

### D1 ledger migration — `integration-work-types` (fourth migration, `packages/controller/src/integration-strategies-schema.ts`, new)

- Frozen literals live with the table owner (`packages/execution/src/integration-schema.ts`):
  - `INTEGRATION_STRATEGY_CHECK = "('merge-no-ff', 'rebase')"` — the create migration's text, now
    frozen as a literal instead of derived (the stored definition a rebuild must match);
  - `INTEGRATION_WORK_TYPES_STRATEGY_CHECK = "('merge-no-ff', 'rebase', 'artifact-publish',
    'manual-receipt', 'none')"`;
  - `INTEGRATION_GIT_BINDING_REWRITES` (`:195`): the four exact fragments the rebuild replaces
    (strategy CHECK + the three `TEXT NOT NULL` binding columns made nullable).
- `createIntegrationWorkTypesMigration(version)` (`integration-strategies-schema.ts`) performs
  `rebuildTable(context, { table: 'integration_operation', rewrite: sql => rewrites.reduce(replaceOnce) })`;
  journal name / allocation key `integration-work-types`. A stored definition that is not the one the
  migration was written for fails loudly (`replaceOnce`), and the accepted `integration-cancelled`
  rebuild text is untouched.
- **Deviation D-D1 (Lead-accepted, stated in the schema docblock):** the ledger's `strategy`
  vocabulary is the **union** of the two Git landing strategies and the three non-Git integration
  strategies. A `git-merge` operation keeps recording `merge-no-ff`/`rebase` because that is the value
  `GitPort.land` consumes on a crash retry; re-recording it as `git-merge` would change retry
  behaviour. `git-merge` (the 4th `IntegrationStrategy`) is therefore represented by its two landing
  strategies; the vocabularies are disjoint and `isNonGitIntegrationStrategy` is the single dispatch
  predicate (`integration-schema.ts:118-190`).
- Record/reader: `IntegrationOperationRecord.strategy: IntegrationLedgerStrategy`,
  `baseSha|approvedHeadSha|approvedDiffHash: string | null` (`:294`), and
  `gitBoundIntegrationOperation()` narrows a row for the Git path (a Git-strategy row without its
  binding is a conflict, never `null` read as a SHA). DDL fix: the create statement interpolates the
  parenthesized frozen literal directly (`CHECK (strategy IN ${INTEGRATION_STRATEGY_CHECK})`) so the
  stored text is byte-identical to the pre-D definition — this fixed the fresh-DB double-parens
  regression (v13 create accepted it, v27 `integration-cancelled` rebuild then failed with "row value
  misused"); verified by a fresh-DB open (§4).

### D2 — controller composition (`packages/controller/src/integration.ts`, `integration-continuation.ts`, `integration-resume.ts`, `task-stop.ts`)

- **Record port, non-Git subject** (`integration.ts:1040-1085`): `read()` first reads the attempt row
  and resolves its **durable plan**; a non-Git plan returns the publication subject with **no**
  worktree read, no review-claim head/diff projection, and no target-head read. The Git branch then
  proceeds exactly as before (queue + worktree seams + claim + `git.resolveHead(checkout)`), with
  `workType`/`integration` added to the subject.
- **Finish-criteria acceptance projection** (`integration.ts:557-700`):
  `EvidenceFinishCriteriaDeps` gains an optional decision reader + clock; `factsFor` projects the
  task's newest `work-acceptance` decision with `latestDecisionOfGate` + `acceptanceFromDecision`, and
  reports a past-deadline pending decision as `expired` **before** the expiry sweep (same rule as the
  acceptance port). Absent reader keeps the documented pre-T09 `acceptance: 'none'` (the harnesses
  that composed the provider before this runtime; the production app always passes the reader).
  Verified by the existing provider tests (`work-finish`) and by the C acceptance tests.
- **Required ports and wiring** (`IntegrationCompositionDeps`, `:200`; assertions `:755-780`):
  `acceptance` and `publication` are required and asserted at construction; `integratorAt` passes
  them. `missingSeam` (`:894`) is **plan-aware** via `integrationPlanOf` (`:850`): a non-Git call
  requires store/version/queue only (no Git, worktree registry, or gate runner); an unreadable plan
  is treated as the Git path (safe direction).
- **Waiting outcomes** (`integration.ts:1486`, `integration-continuation.ts:435`): the composition
  and the continuation pass record a pending **work acceptance** as `waiting` with the acceptance
  decision named — the non-Git operation is resumed by the same continuation pass that resumes Git
  waits (no new queue, no new scheduler kind).
- **Recovery boundary** (`integration-resume.ts:980-1010`): a non-Git previous operation is refused
  `CAPABILITY_UNSUPPORTED / non-git-recovery-unsupported` before the Git-shaped journal is read; the
  projection/Journal helpers are narrowed to `GitBoundIntegrationOperationRecord`; corrupt Git rows
  get `CONTRACT_MISMATCH / integration-record-incomplete`. The release-approval carrier
  (`integration-approval.ts:388/:476`) refuses a `null`-head (non-Git) row with
  `TASK_CONFLICT / non-git-release-gate` instead of filing a decision bound to `null` (defensive;
  the integrator never asks on that path).
- **Stop boundary** (`task-stop.ts:113/:904`): a stop over an in-flight non-Git operation that has
  not recorded its durable publication is answered `pending-stop` with the new reason
  `non-git-publication-unverifiable` and an integration manifest: no claimed rollback, no fabricated
  head comparison, no silent cancellation. A non-Git operation already in `landed` is finalized by
  the existing branch (the effect is durable, nothing to roll back).

### D3 — app wiring (`packages/controller/src/app.ts`, `index.ts`, `scheduler-events.ts`)

- **Four allocator-tail migrations**, in this fixed order (fresh-DB probe on a scratch allocator:
  base v6, then the 25 existing allocated migrations, then):
  `attempt-work-type` → **v32**, `work-acceptance-gate` → **v33**, `artifact-publish` → **v34**,
  `integration-work-types` → **v35** (total canonical list 35). Journal names are exactly those four;
  allocated numbers are handed out by the allocator, never typed (`app.ts:571-605`).
- **Production ports composed unconditionally** (`app.ts:1930-1980`): `createWorkAcceptance`,
  `createArtifactPublication` (server-established publisher `{kind:'owner', id:'owner'}` — the
  embedded deployment's operator identity, the same shape the routes stamp), and
  `createEvidencePublisher`, each over store/graph/clock/epoch resolvers. The integration composition
  receives `acceptance: workAcceptance`, `publication: artifactPublication`
  (`app.ts:3212-3250`), and the finish-criteria provider now receives the decision reader
  (`decisions: store => createHumanDecisionStore(...)`, `clock`).
- **Publish application command** (`app.ts:1286` interface, `app.ts:2921` implementation):
  `application.publishEvidence(command: PublishEvidenceCommand, meta: OperationMeta): Promise<Result<PublishedEvidence>>`.
  The server stamps the owner actor; the command carries none (contract carrier rule), and the payload
  must carry the same identity. **No HTTP/CLI route is added** (T17 boundary); this is the application
  surface the operator route or a test calls.
- **Exports**: `integration-strategies-schema.ts` names/factory exported from `controller/src/index.ts`
  (`:620-634`), `NON_GIT_BARRIER_REASON` exported (`:633`); execution barrel exports the new ledger
  types/literals/helpers (`packages/execution/src/index.ts:113`).
- **Anchor landmine**: `scheduler-events.ts` re-derived for slice B's file movement and slice D's
  integration.ts growth: `dependency.closed` → `packages/controller/src/integration.ts:145`,
  `agent.idle` → `packages/controller/src/attempt-launch.ts:135`, `agent.failed` → `:136` (each points
  at a code line carrying the literal; the two suites that re-derive them are green, §4/§5).

### D4 — tests

- `tests/integration-nongit.test.mjs` (**new, 14 tests**): per-strategy dispatch (research/analysis/
  document/artifact-publish, manual/manual-receipt, non-git-ops/none) with **zero Git calls**; real
  `createArtifactPublication` over a real store — publication row, version 1, content hash equal to
  the stored artifact hash, owner actor, `task_revision` CAS witness, replay writes no second
  version; pending acceptance (row open, task integrating, no `done`) then answered ⇒ done; expired ⇒
  `FINISH_CRITERIA_UNMET`; missing evidence ⇒ `FINISH_CRITERIA_UNMET`; non-approved review refused
  before any row; wrong integration mode ⇒ `CAPABILITY_UNSUPPORTED / integration-mode-mismatch`;
  Git-shape row over a publication task ⇒ `CAPABILITY_UNSUPPORTED / work-type-plan-mismatch`;
  publication refusal propagated typed and recorded on the open row; crash-window retry republishes
  to one version.
- `tests/lib/integration-ledger.mjs` (shared harness): `fakeAcceptance`, `fakePublication` (idempotent
  by operation id), `publicationSubject`, non-Git rows/rebuild migration in `openLedgerStore` (version
  101), and the shared fake graph now carries the task's reserved `workType`/`workTypeProblem` across
  a transition (the pure `transitionTask` rebuilds a Task and drops the optional tail; the production
  projection keeps the metadata — see §7 D7). `buildIntegrator` requires the two new ports.
- Six `tests/integrator-*.test.mjs` harnesses: new required deps supplied as **throwing** fakes on the
  Git path (the code path must never reach the non-Git ports) + the `workType`/`integration`
  discriminator on their Git subjects.
- `tests/work-finish.test.mjs` (Lead-granted; B's current 28-test file): exactly the pre-D non-Git
  integrator assertions flipped — (a) the admission-refusal test replaced by the publication-plan
  admission/pending/answered test (`:843`), (b) a new unsuitable-mode refusal test (`:900`),
  (c) the finalize non-code-refusal pin replaced by the Git-row/plan mismatch refusal (`:1027`), plus
  the static app-wiring assertion updated for the multi-line provider block (`:1209`). No other test
  weakened; worker-no-done and F1 regressions untouched.
- Updated suites for the new required deps/semantics: `integration-composition` (required-port
  assertions + inert HTTPS ports), `integration-resume`, `integration-production`, `operator-stop`,
  and the four migration pins: `scripts/smoke.mjs` (+29 count/tail names), `tests/app-store.test.mjs`
  (29 keys/versions), `tests/model-request.test.mjs` (slice(-15)), `tests/instance-migration.test.mjs`
  (25 withheld + upgraded effects), `tests/integration-ledger.test.mjs` (rebuilt DDL text pin +
  non-Git row insert + frozen literals). No production code was changed for the pin updates.

## 3. Commands and exit codes

All runs from `H:\Repo\DSH-MyWork` with the pinned environment; every batch ran under the outer
cross-agent gate lock (`node .tmp/gate-lock.mjs acquire --owner impl-integration …` … `release`) and
released even on failure; builds also under `scripts/with-build-lock.mjs`.

| # | Command | Exit | Observation |
|---|---|---|---|
| 1 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` | **0** | full workspace build on the final tree (repeated after every source change; last at the anchor fix) |
| 2 | `node node_modules/typescript/bin/tsc -r … typecheck` (all 15 projects; also `pnpm -r run typecheck`) | **0** | 15/15 projects typecheck clean on the final source (run while the gate was held by another agent; read-only) |
| 3 | `node scripts/run-tests.mjs tests/app-store.test.mjs tests/instance-migration.test.mjs tests/integration-ledger.test.mjs` | **0** | **14/14 pass** — fresh app over all 35 canonical migrations incl. v13 create → v27 cancel rebuild → **v32-v35** tail; legacy→full upgrade; rebuilt ledger DDL; non-Git row insert |
| 4 | `node scripts/run-tests.mjs tests/integration-nongit.test.mjs` | **0** | **14/14 pass** (new suite, §D4) |
| 5 | `node scripts/run-tests.mjs tests/integration-composition.test.mjs tests/integration-continuation.test.mjs tests/integration-resume.test.mjs` | **0** | **52/52 pass** |
| 6 | `node scripts/run-tests.mjs tests/integration-nongit.test.mjs tests/integrator-admission.test.mjs tests/integrator-approval.test.mjs tests/integrator-commit.test.mjs tests/integrator-conflict.test.mjs tests/integrator-finalize.test.mjs tests/integrator-gates.test.mjs` | (pre-final intermediate run) | non-Git failures found and fixed: pre-plan bridge (§7 D5) and the fake-graph workType loss (§7 D7); after the fixes the non-Git file and the composition batch above are green, and the six integrator suites were then covered by the E-run composition batch (green) |
| 7 | `node scripts/run-tests.mjs tests/work-finish.test.mjs tests/operator-stop.test.mjs tests/task-stop-and-cancel.test.mjs` → then split | **0** after fix | first run found the stale static app-wiring assertion (`work-finish:1209`); after the assertion update + anchor fix: `scheduler-events + work-finish + integration-ledger` **43/43 pass exit 0**; `operator-stop + task-stop-and-cancel` **24/24 pass exit 0** |
| 8 | `node scripts/run-tests.mjs tests/integration-production.test.mjs tests/integration-gate-continuation.test.mjs tests/stage4-gate.test.mjs` | **0** | composed Git regression green; `stage4-gate` 25/25 in the tail, including the composed ready→…→done path and the reject/stall/recover arms; the `integration.ts:145` anchor suite passes in this batch |
| 9 | `node scripts/run-tests.mjs tests/work-acceptance.test.mjs tests/artifact-publish.test.mjs tests/attempt-work-type.test.mjs tests/work-type-plan.test.mjs tests/human-decision.test.mjs tests/events.test.mjs tests/app-store.test.mjs tests/model-request.test.mjs tests/instance-migration.test.mjs` | **0** | **146/146 pass** — the wide pin/neighbour batch: C's acceptance/publish suites, B's durable-plan/schema suites, A's plan suite, human-decision gate vocabulary, event catalogue, and all four migration pins |
| 10 | `node scripts/run-tests.mjs tests/integration-composition.test.mjs tests/integration-production.test.mjs tests/integration-gate-continuation.test.mjs tests/stage4-gate.test.mjs tests/review-queue.test.mjs tests/review-reject-continuation.test.mjs tests/admission-routing.test.mjs` | **0** | **96/96 pass** — the wide composed/neighbour batch; `git-merge` behaviour is unchanged: stage4-gate's composed ready→assigned→executing→awaiting-review→reviewing→approved→integrating→done path with real commits, plus the reject/reject-limit/stall/recover arms, are green |
| 11 | `node scripts/smoke.mjs` | **0** | `smoke: all steps passed` — the mount opens real state on a fresh `DSH_HOME` over the final migration list |
| 12 | two built-artifact mutations (see §6), each followed by byte-for-byte restore and a green re-run | **1** (mutated) / **0** (restored) | M1 dispatch predicate forced `false`: **12/14 fail**; M2 pending-acceptance branch bypassed: **2/14 fail**; SHA-256 before = after = `CB764C8E…FEE5B8`, restored run **14/14 pass exit 0** |
| 13 | **fix round (D-review F1–F4):** `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` on the fixed tree | **0** | lib rebuilt newer than every source (the intermediate TDZ version captured by impl-e2e's race is gone) |
| 14 | `node scripts/run-tests.mjs tests/integration-nongit.test.mjs tests/integration-continuation.test.mjs tests/integration-resume.test.mjs tests/operator-stop.test.mjs` | **0** | **73/73 pass** — F1 cancelled-acceptance refusal, F3 returned-publication verification, F4(a) non-Git recovery refusal, F4(b) non-Git stop barrier, F4(c) continuation acceptance wait, F2 landed-non-Git stop classification, all green |
| 15 | `node scripts/run-tests.mjs tests/integration-nongit.test.mjs tests/work-finish.test.mjs tests/integration-ledger.test.mjs` | **0** | **49/49 pass** |
| 16 | `node scripts/run-tests.mjs tests/integration-composition.test.mjs tests/integration-production.test.mjs tests/integration-gate-continuation.test.mjs tests/stage4-gate.test.mjs` | **0** | **43/43 pass** — the Git path/`stage4-gate` regression after the fix round |
| 17 | `pnpm -r --workspace-concurrency=1 run typecheck` | **0** | 15/15 projects clean on the fixed source |

**Fresh-DB evidence (bug found by impl-control's F7 probe, fixed and re-verified):** before the fix a
fresh database created `CHECK (strategy IN (('merge-no-ff','rebase')))`; the v27 rebuild then failed
`migration 27 (integration-cancelled) failed; cause: row value misused`. After the one-line DDL
interpolation fix, rows #3/#4 above open a brand-new home over all 35 migrations and a legacy database
upgrade, both exit 0. Frozen v13/v27 texts remain byte-identical (verified by the frozen-literal test).

## 4. Cross-slice observations (not D's claims)

- **impl-e2e's composed six-type matrix is GREEN 12/12** and the D-owned pin suites it ran are green —
  that is E's/Lead's evidence, not asserted by this slice. E also confirmed the four migration tail
  names/order (29 allocated) and the six-type composed path (worker → review → publish → acceptance →
  done) on this tree.
- Slice B's scheduler anchor movement and slice E's `review-queue` non-Git gate exemption are their
  edits; this slice only re-derived the two anchor line numbers (scheduler-events.ts) and did not
  touch `review-queue.ts`.

## 5. Wide batch (final, exact commands)

Run under the outer gate lock, released afterwards; full workspace build was already exit 0 on this
tree and no source changed between build and these runs (anchor numbers only, which are inside the
built controller bundle — rebuilt and verified in §3 rows 7/9).

- `node scripts/run-tests.mjs tests/work-acceptance.test.mjs tests/artifact-publish.test.mjs
  tests/attempt-work-type.test.mjs tests/work-type-plan.test.mjs tests/human-decision.test.mjs
  tests/events.test.mjs tests/app-store.test.mjs tests/model-request.test.mjs
  tests/instance-migration.test.mjs` → **exit 0, 146/146 pass, 0 fail** (80.8 s).
- `node scripts/run-tests.mjs tests/integration-composition.test.mjs
  tests/integration-production.test.mjs tests/integration-gate-continuation.test.mjs
  tests/stage4-gate.test.mjs tests/review-queue.test.mjs tests/review-reject-continuation.test.mjs
  tests/admission-routing.test.mjs` → **exit 0, 96/96 pass, 0 fail** (50.9 s). This batch contains
  the `git-merge` regression: stage4-gate drives the accepted composed code path
  ready→assigned→executing→awaiting-review→reviewing→approved→integrating→done with real commits
  (2 commits, real worktrees) and the reject/reject-limit/stall/recover arms; integration-production
  and integration-gate-continuation drive the production review/integration composition. **No
  `git-merge` behaviour changed** — the acceptance/publication dispatch is additive and only the
  recorded-plan branch differs.
- `node scripts/smoke.mjs` → **exit 0**, `smoke: all steps passed` (fresh `DSH_HOME`, real state
  over the 35-migration canonical list; diagnostics/CLI/adapter plugin steps included).

Note on an earlier transient red: the first stop/work-finish batch reported one failure in
`work-finish`'s static app-wiring assertion (it assumed a one-line provider call; D builds a small
block with the new decision reader) — a test-only assertion updated as part of the Lead-granted
`work-finish` flips; after the update and the anchor rebuild that batch is exit 0 (§3 row 7).

## 6. Negative controls / mutation checks (built-artifact level, byte-for-byte restore)

The tests are shown to be able to fail, and the restore is proven by hash:

| Mutation | File/site | Result |
|---|---|---|
| **M1** — make the strategy dispatch predicate always `false` (a non-Git row would take the Git branch) | `packages/execution/lib/index.js` (built bundle, `isNonGitIntegrationStrategy` body → `return false`) | `tests/integration-nongit.test.mjs` → **exit 1, 2 pass / 12 fail**; restored |
| **M2** — bypass the pending-acceptance non-terminal branch (pending would fall through to the criteria) | `packages/execution/lib/index.js` (`if (acceptance !== void 0 && … )` → `if (false)`) | `tests/integration-nongit.test.mjs` → **exit 1, 12 pass / 2 fail**; restored |

Restore evidence: SHA-256 of the bundle before mutations `CB764C8ECCEB755B5A1D00781586C9A7E8244A1734E0E708AE19824950FEE5B8`;
after each restore and after the final restore the same value (`MATCH=True`), and the restored run is
**14/14 pass, exit 0**. The backup copy lived only in `.tmp/` and was removed at the end of the
check. No source file was mutated; the built artifact was restored exactly, and the source/lib
correspondence was already established by the build in §3 row 1 (no source edit after it except
anchor numbers, rebuilt in §3 row 7)._

## 7. Deviations and decisions the reviewer should target

- **D-D1 — ledger strategy union (`git-merge` represented by its landing strategies).** Accepted by
  Lead before implementation; docblock on `IntegrationLedgerStrategy` and this report state the
  reason (crash-retry `git.land` value must not change). Reviewer target: whether the dispatch
  predicate is unambiguous (it is: two Git values vs the other three; a stored value is never both).
- **D-D2 — write scope extension, Lead-approved.** The plan's §D write-scope line names only
  `execution/src/integrator.ts`, but D1 is unimplementable without the table owner
  (`execution/src/integration-schema.ts` record/DDL/frozen literals + barrel) and the new migration
  module (`controller/src/integration-strategies-schema.ts`). Changes are additive; frozen old
  literals are untouched.
- **D-D3 — `createEvidenceFinishCriteria.decisions` is optional.** The production app always passes
  the reader; absent keeps the documented pre-T09 `acceptance: 'none'` projection so the harnesses that
  composed the provider before the runtime (B/C tests, `work-finish` provider tests) stay valid
  without claiming the new behaviour. Reviewer target: the production path is unconditional; the
  `work-finish:1209` static test asserts the decisions/clock wiring.
- **D-D4 — `work-finish` four pre-D assertions flipped** (Lead-granted; B's report §D7 assigned them
  to D). Exact ranges: the admission-refusal test (~:833 before, replaced at :843), the finalize
  non-code pin (c) (~:960 before, replaced at :1027), the helper gains the two required fakes, the
  static provider assertion updated (:1209). The other 24 tests are unchanged.
- **D-D5 — deprecated pre-plan bridge migrated out of the integrator.** All four
  `runnableWorkTypeRefusal` call sites in `integrator.ts` now use `workTypePlanRefusal` (A §A5); the
  remaining references are **only** the bridge's own module doc/definition
  (`packages/core/src/worktype-plan.ts:34,:312-325`) and the additive export
  (`packages/core/src/index.ts:561`). **Zero runtime consumers.** Per Lead, the bridge stays exported
  as deprecated (deleting it would touch A's file + tests outside this slice’s grants).
- **D-D6 — the non-Git review-approved invariant is state-only.** There is no head/diff to re-derive;
  the honest replacement (review names this attempt on this task revision; the durable evidence it
  approved is read again by publication/criteria) is documented on
  `PublicationIntegrationSubject` and enforced at admission and finalize. This is weaker than the
  Git currency check by construction and is a **stated boundary**, not a quiet weakening.
- **D-D7 — shared test graph fake carries the reserved work metadata across transitions.** The pure
  `core.transitionTask` rebuilds a Task from its known fields and drops the optional `workType`/
  `workTypeProblem` tail (pre-existing core behaviour, not changed by D); production graph projections
  re-read the backend metadata, so this has no production impact, but the shared
  `tests/lib/integration-ledger.mjs` fake now re-attaches it. This was a real red herring during D's
  own verification; composed suites whose fixtures spread `{...task, state, revision}` are unaffected.
- **D-D8 — non-Git recovery is a typed boundary.** `integration-resume` (authority) and
  `Integrator.resumeIntegration` answer `CAPABILITY_UNSUPPORTED / non-git-recovery-unsupported`; the
  ordinary continuation pass finishes non-Git operations. The Git-shaped journal is not generalized
  in this slice.
- **D-D9 — `app.publishEvidence(command, meta)`** takes no actor: the server establishes
  `{kind:'owner', id:'owner'}`; this is the application command, **not** an HTTP route (T17). The
  payload must carry the same actor or the publisher refuses (C's identity rule).
- **D-D10 — stop boundary for in-flight non-Git operations is `pending-stop`**, not cancellation: no
  Git barrier exists to verify and an immutable publication is not rolled back; the manifest records
  the exact row. A non-Git `landed` operation is finalized by the existing stop branch.
- **D-D11 — acceptance expiry is refused by the existing criteria gate**, not by a new attention
  reason or a settlement; re-requesting an expired acceptance is the named remainder from plan 28 §9.
- **D-D12 — `integration.ts:145` anchor** (was 131): the line moved by D's import/docblock additions;
  both re-deriving suites are green.
- Not implemented (stated boundaries of T09/D): no non-worktree execution, no non-diff review path,
  no HTTP/CLI publish route (T17), no GUI output of publications, no verification-name evaluator
  (enumerated criteria remain declared; acceptance questions carry them), no acceptance expiry
  re-request, no live DSH canary/cutover. Full T05/Stage5 is not claimed.

## 8. Reviewer risk targets (most likely to be wrong)

1. **`admit`/`finalizePublished` ordering and the review invariant** (`integrator.ts:1342-1500`,
   `:2314-2420`): does any non-Git path publish before re-checking the review? Is the durable-vs-task
   plan mismatch refused at both admission and finalize? (My tests cover stale review, wrong mode,
   Git-row/plan mismatch, but a reviewer should read the order, not the tests.)
2. **The ledger rebuild** (`integration-strategies-schema.ts` + `integration-schema.ts:162-230`):
   `replaceOnce` on the exact stored fragments, the nullable binding on a STRICT table, the rebuilt
   index/rows, and the frozen v13/v27 literals. Reviewer target: run the legacy-upgrade path in
   `instance-migration`/`integration-ledger` and inspect the stored SQL themselves.
3. **Required-port assertion and app wiring**: a deployment must fail at wiring, not at `done`; the
   acceptance projection must read the task's newest `work-acceptance` decision and project expiry
   before the sweep. Reviewer target: compose the application with a missing/odd port.
4. **No Git call for non-Git plans**: `records.read` must not read worktrees/git for a non-Git plan;
   `resumePublished`/`finalizePublished` must not call `ensureApproval`/`runGates`/`land`. Reviewer
   target: instrument the ports (the new suite's zero-call assertions are the model).
5. **The publication identity vs `publicationOf`**: finalize must use the **returned** publication
   (content-idempotent re-publish may return the operator's row), never require
   `publicationOf(integrationOperationId) !== undefined`. Reviewer target: seed an operator-published
   document and integrate it.
6. **Continuation/pending semantics**: a pending acceptance must be a successful non-terminal outcome
   on every pass (idempotent re-request, row open, task `integrating`), and the continuation pass must
   report it as `waiting` and resume it. Reviewer target: run two passes.
7. **`work-finish` flips**: confirm only the four named assertions changed and nothing else weakened
   (B's 24 other tests stay green).
8. **The `workTypePlanRefusal` migration**: no declared non-Git type may be refused merely for being
   non-Git, and malformed/unreadable values must still be typed refusals; the bridge has zero runtime
   consumers.
9. **Anchor pins**: `integration.ts:145`, `attempt-launch.ts:135/136` — validate that the tests'
   re-derivation actually reads the intended code lines after any further file movement.
10. **Test-fixture fidelity**: the shared fake graph's workType re-attachment (D-D7) is test-only; a
    reviewer should confirm no production adapter relies on the pure transition for the plan.

## 9. Fix round — D-review findings (PASS WITH FINDINGS: F1/F2 MAJOR, F3/F4 MINOR; all applied)

The independent review (`.work/plan-v0.3/evidence/t09-full-2026-11-08/D-review.md`, verdict
PASS WITH FINDINGS) found two MAJORs and two MINORs; this section is the implementation record.
The reviewer's §"Невоспроизводимые утверждения" item 1 (report absent) is superseded: this report
was written at 03:51, before the reviewer's 03:58 snapshot was read back — the slice-D source it
reviewed is the same source, and this report is the claim set now.

- **F1 (MAJOR) — cancelled work-acceptance treated as pending.** Fixed at
  `integrator.ts:2431`: `finalizePublished` now waits **only** on
  `acceptance.state === 'pending'`. `none` — the projection of a cancelled decision (core
  `acceptanceFromDecision: cancelled → none`; the stop engine cancels a task's pending decisions
  before the boundary) — falls through to the T09 criteria, which refuse an `always` work type with
  the existing `FINISH_CRITERIA_UNMET` (`humanAcceptance.observed: 'none'`). No new attention reason,
  no settlement; row stays `landed`, task stays `integrating`.
  Test: `tests/integration-nongit.test.mjs:280` — cancelled projection ⇒ `FINISH_CRITERIA_UNMET`,
  no `done`, no `needs-attention`, row open.
- **F2 (MAJOR) — task stop over a landed non-Git integration answered `already-completed`.** Fixed in
  `task-stop.ts:892-916` (`integratingBoundary`): after a successful `finalize`, the boundary reads the
  task again and classifies **on the graph state** — `already-completed` only for `done`; anything else
  is `pending-stop` with `integration-finalize-incomplete:<state>` (or
  `integration-finalize-unreadable:<code>` when the task cannot be read). The existing escalation path
  then moves the task to `needs-attention` and the stop intent is **not** closed as cancelled — an
  operator stop is honoured instead of dropped. The Git path is unaffected (it cannot return `ok`
  without the `done` transition); `operator-stop`'s existing `already-completed` pins and the
  real-integrator probe stay green.
  Test: `tests/operator-stop.test.mjs:841` — non-Git `landed` row + pending acceptance ⇒
  `pending-stop`/`integration-finalize-incomplete:integrating`, task `needs-attention`, intent
  `escalated`, nothing cancelled.
- **F3 (MINOR) — returned publication discarded.** Fixed in `ensurePublished`
  (`integrator.ts:1305-1345`): the **returned** publication is read and verified against the request —
  it must name this task and the plan's `deliverableKindFor(workType)`, and carry a well-formed
  identity (`publishId`, `operationId`, `artifactId`, lowercase SHA-256 `hash`, positive `version`,
  `{kind:'owner'}` actor). Its `operationId` is deliberately **not** required to equal this
  operation's id: a content-idempotent reuse answers the operator's row. A record that fails the check
  is refused `CONTRACT_MISMATCH / publication-unverified` on the open row (recorded refusal, no
  advancement). `publicationOf(integrationOperationId)` is still never used.
  Test: `tests/integration-nongit.test.mjs:434` — a port answering another kind ⇒ typed refusal +
  recorded refusal; the per-strategy loop asserts the spy call names the integration operation, task,
  attempt and expected kind.
- **F4 (MINOR) — three source-only branches now have tests.** (a) non-Git recovery refusal:
  `tests/integration-resume.test.mjs:548` — seeded non-Git `needs-attention` row ⇒
  `CAPABILITY_UNSUPPORTED / non-git-recovery-unsupported`, zero Git calls, no fresh approval, no
  recovery row, graph unchanged. (b) non-Git stop barrier: `tests/operator-stop.test.mjs:634` —
  unlanded non-Git row ⇒ `pending-stop` with `NON_GIT_BARRIER_REASON`, manifest written, ledger stays
  `landing`, intent escalated, nothing cancelled. (c) continuation acceptance wait:
  `tests/integration-continuation.test.mjs:320` — a pass over an open non-Git row whose outcome is
  `acceptance: pending` records `waiting` with `waiting for work acceptance "accept-1"`, row stays
  open and is resumed by the same pass (not reported resumed/integrated).
- **E-review F1 (MAJOR evidence gap) — D-level compensation included.** The per-strategy loop
  (`tests/integration-nongit.test.mjs:145-192`, now covering research, analysis, document, manual)
  asserts the publication port is a **spy** called **exactly once** with
  `op: 'publishDeliverable'`, the integration operation id, task, attempt, workspace and the plan's
  kind; the `none` plan test (`:193-220`) asserts the spy observed **zero** calls. This is the
  load-bearing seam proof for document/manual, where the composed E matrix cannot observe a new
  publication row because the production port answers the operator's content-idempotent row (E cites
  this test and documents the matrix limitation). Negative control M1/M2 in §6 killed this suite; the
  F3 negative control is the wrong-kind port above.
- Test-harness support: `fakePublication` gained `overrideKind`/`overrideTaskId`
  (`tests/lib/integration-ledger.mjs:593-614`) for the F3 negative control. No production behaviour
  changed for tests.

Regressions after the fixes (all gate-locked, lock released between batches, rebuilt lib):
build exit 0; fix batch **73/73 exit 0**; integration-nongit+work-finish+integration-ledger
**49/49 exit 0**; integration-composition+integration-production+integration-gate-continuation+
stage4-gate **43/43 exit 0**; typecheck 15/15 exit 0. The accepted `git-merge` path is unchanged: its
13 admission guards, eight finalize checks, landing/gates/replay code are untouched, and the composed
`stage4-gate` ready→…→done path with real commits is green after the round.

## 10. Status

**READY_FOR_REVIEW (D fixes applied; supersedes the pre-fix state)** — report self-contained, all
batches final:

- Pre-fix round (recorded for the audit trail): build exit 0; fresh-DB open over all 35 canonical
  migrations + legacy→full upgrade green (14/14); slice-D focused integration-nongit 14/14,
  composition/continuation/recovery 52/52, stop/work-finish/anchor/ledger 43/43 + 24/24; wide
  pin/neighbour 146/146, composed/review/queue 96/96; smoke `all steps passed`; two built-artifact
  mutations killed 12/14 and 2/14 tests (restored byte-for-byte, SHA-256 match); impl-e2e's independent
  composed six-type matrix GREEN 12/12 on that tree (E's/Lead's evidence, not assumed by this slice).
- **Fix round (D-review F1–F4, §9):** all four findings applied; fixed-tree build exit 0; fix batch
  **73/73**; integration-nongit+work-finish+integration-ledger **49/49**; composed/`stage4-gate`
  **43/43**; typecheck 15/15 — every command exit 0. `integration-nongit` now covers 16 tests (the
  per-strategy spy loop + none-zero-call + cancelled-acceptance + wrong-publication cases added), and
  the two `operator-stop` F2/F4(b) tests + one continuation F4(c) test + one resume F4(a) test are
  green. No source was edited after this fixed build; the lib is newer than every source.
- The accepted `git-merge` path is **behaviourally unchanged** (stage4-gate/integration-production/
  integration-gate-continuation green; guards/finalize/gates/replay untouched by the fix round).

No acceptance is issued here; no commit/push was made; the live DSH profile, task board, plan docs
and README were not touched. Remaining uncertainties: the honest non-Git review invariant is
state-only (D-D6), and recovery/expiry remainders are stated boundaries (§7); the shared fake-graph
metadata re-attachment (D-D7) is test-only; E's matrix limitation for document/manual publication
reuse is covered by the D seam spy (E-review F1 compensation, §9). Ready for the reviewer's
fix-verification and the Lead's final full gate; if either requires a change, this report will be
amended and the fix round recorded here.
