# T09 full — Slice B (durable work-type plan + execution/launch/resumeWaiting): implementation evidence

- **Card / slice:** shared task `task-2`; slice B of `.work/plan-v0.3/28-FULL-T09-2026-11-08.md` (§"Срез B", B1–B5), plus two Lead-approved narrow scope extensions (`admission-routing.ts`, `review-queue.ts`).
- **Mode:** execute (author). This report is a claim to be reviewed; it issues no acceptance and no `PASS`.
- **Baseline:** branch `stage5/board-surface`, HEAD `67f1c23af40df2f33242f8a40488429f3a62b27b` (`67f1c23`). The working tree already carried **slice A** (impl-core, uncommitted) when this slice started; slice C (impl-control) was landing in parallel during the batches. Files outside this slice's list that appear modified in `git status` are **not** mine and are not claimed here.
- **Runtime:** pinned Node **v24.22.1** (not the system v26), `TEMP`/`TMP` under `C:\Users\Dmitry\AppData\Local\Temp`, `npm_execpath` pointing at the pnpm shim.
- **Status:** `READY_FOR_REVIEW`.

## 1. Baseline / dependency gate

Slice A was already in the working tree (contracts/core plan vocabulary + pure resolvers). This slice consumes it: `WORK_TYPE_PLANS`, `resolveWorkTypePlan`, `workTypePlanRefusal`, `workTypePlanMismatch`, `isRunnableWorkTypeExecution`, `ClaimCommand.workType?`, `AttemptRecord.workType?`, `WorkerAdmission.workType?`.

| # | Command | Exit | Observation |
|---|---|---|---|
| B0 | `node --version` | 0 | `v24.22.1` |
| B1 | `git rev-parse HEAD`; `git status --porcelain` (before edits) | 0 | `67f1c23`; tree carried slice A's uncommitted changes |
| B2 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` (first build after the implementation landed) | **0** | 15 workspace projects (log `.tmp/checks/24396/`) |
| B3 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` (final, after the last source edit) | **0** | 15 projects (log `.tmp/t09-b-build-final.log`) |
| B4 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs typecheck` | **0** | all 15 workspace packages (log `.tmp/t09-b-typecheck.log`) |

The full `node … check` gate was **not** run by me (it belongs to the Lead's final gate).

## 2. What was done (B1–B5)

All source edits are inside the slice write scope except the two Lead-approved extensions (D1/D2 below). No commit, no push, no edit of `app.ts`, `integrator.ts`, `controller/integration.ts`, `controller/index.ts`, smoke/pin files, plan docs, README or the live profile.

### B1 — allocated `attempt.work_type` migration (`packages/execution/src/attempt-work-type.ts`, new; `index.ts:55-63`)

- `:38` `ATTEMPT_WORK_TYPE_SCHEMA_NAME = 'attempt-work-type'`; `:41` column/table constants; `:60` `ATTEMPT_WORK_TYPE_CHECK` is a **frozen six-name literal** (slice-B review F3): the migration must create the same CHECK forever, so the contract's `WORK_TYPES` is compared against it by a derivation test but never read to build it — a vocabulary append needs a widening migration (`rebuildTable` + `replaceOnce` on the literal, the `work-acceptance-gate-schema` recipe), never a rewritten DDL. `:69` `ATTEMPT_WORK_TYPE_DDL = ALTER TABLE attempt ADD COLUMN work_type TEXT CHECK (work_type IN (…))` — additive, **nullable**, no `DEFAULT`, frozen old DDL untouched; the whole statement is pinned verbatim by the test.
- `:71` `createAttemptWorkTypeMigration(version)` — allocator-tail factory (same shape/validation as `createIntegrationMigration`/`createAttemptWorktreeMigration`): the version is handed in, never typed here; malformed versions raise `ExecutionError('invalid-input')`.
- `:100` `assertAttemptWorkTypeSchema(executor)` — typed `schema-missing` when the column is absent, by column **name** (the version is allocated at the composition root), the same technique `assertAttemptWorktreeSchema` uses.
- Exported additively from the execution barrel (`packages/execution/src/index.ts:55-63`).

### B2 — store + claim saga (`packages/execution/src/store.ts`, `service.ts`)

- `store.ts:85` `AttemptRow.work_type?` (optional: a database opened without the additive migration has no such key); `:139-142` `toAttempt` maps a non-NULL value into `AttemptRecord.workType` and leaves `NULL`/absent absent (the documented `absent ⇒ code` rule). The raw value is kept (not filtered) so `workTypePlanMismatch` can refuse an unreadable stored value instead of silently planning `code`.
- `store.ts:383-437` `insertAttempt` writes the plan **in the same INSERT that mints the attempt** when the caller names one. When no plan is named the pre-T09 statement is used unchanged — that is the deliberate back-compat rule (D4): every accepted caller and every database without the migration keeps working, and a claim that *does* name a plan gets the typed `schema-missing` of `assertAttemptWorkTypeSchema` instead of the insert's "already holds an authoritative execution lease" wrapper.
- `service.ts:423-428` `requireClaim` validates `ClaimCommand.workType` with `isWorkType`: a value outside the closed six is `ExecutionError('invalid-input')`, never a plan.
- `service.ts:1200-1209` `claim` decides the plan **before §9 step 1 writes anything** and — the load-bearing part — before `attemptAndComplete` reaches `git.resolveHead` (`:906`) and `worktrees.prepare` (`:1039`). A plan this deployment cannot execute is the typed `CAPABILITY_UNSUPPORTED` `Result` from `workTypePlanRefusal`, so no attempt row, no fence token, no checkout and no graph claim are created. No currently declared plan is refused; the guard is what keeps "declared" from silently meaning "executed" when a later contract appends an execution plan.
- `service.ts:749/891` `createAttempt`/`attemptAndComplete` take the work type and put it on the attempt record; `:1383` the claim passes `command.workType`; `:1745-1759` `recover`'s `create-attempt` branch decides the plan from the task it just observed (the crash happened before the attempt existed, so there is no durable copy), refuses unreadable/unrunnable plans before the base pin and checkout, and records the observed plan on the attempt it recreates.

### B3 — launch + worker (`packages/controller/src/attempt-launch.ts`, `packages/execution/src/worker.ts`)

- `attempt-launch.ts:1599-1638` `workTypeClaimRefusal(task)` (function at `:1626`) is now plan-aware: unreadable (projection `workTypeProblem`, or a malformed value a port answered without a marker) is the core's typed `CAPABILITY_UNSUPPORTED`/`work-type-unreadable`; otherwise a plan this deployment cannot execute is `workTypePlanRefusal`. `precheck` (`:948-969`, call at `:959`) calls it before the §9 claim; `launch` (call at `:1091`) and `resume` (call at `:1275`) keep it as the second-line race refusal. Full T09: every declared type is runnable, so what these lines still refuse is an unreadable type or an unrunnable plan — **not** a non-`code` type. The refusal is also **task-scoped** (slice-B review F5, `:1626-1655`): the unreadable path carries `details.taskId` + `details.workTypeProblem` and a message `task "<id>" carries an unreadable work type…`; the plan-unrunnable path carries `details.taskId`. Precheck/launch records have no `details`, so the message is the operator's only pointer to the card.
- `launch`/`resume` keep carrying the **task's observed** work type on `WorkerAdmission` (`:1122-1128`, `:1328-1334`). The admission is an observation; the durable row is the authority.
- `worker.ts:1803-1809` validates the admission's plan (`workTypePlanRefusal`) before the claim; `:1810-1830` passes `workType` into `saga.claim`, so a worker-minted attempt records the plan in the same INSERT.
- `worker.ts:1880-1897` **cross-checks the admission's observed plan against the durable attempt row after the claim and before the worktree/session path**: `workTypePlanMismatch(attempt.workType, undefined, admission.workType, undefined)`; a mismatch is the typed `CAPABILITY_UNSUPPORTED` (`work-type-plan-mismatch` / `work-type-unreadable`) and the attempt is **not settled** (it was claimed, not run — the `attempt-launch.ts:43-47` rule; the §49 reaper owns the row).
- `worker.ts:1493-1516` `gateVerdictsFor` (skip at `:1514`) runs workspace gates **only when the durable plan's integration is `git-merge`**; a non-Git plan records no build/test/boundary verdicts (its verification is its own required evidence + acceptance, plan 28 §B3).
- `worker.ts:1958-1966` `resumeAttempt` refuses a durable plan whose execution this deployment cannot run before the worktree is resolved/session adopted.
- `worker.ts:900-930` the worker report body now carries `workType` and the full `plan` (read from the **durable** attempt row), additive fields only (D8).
- `WorkerAdmission.workType` docblock rewritten (`:250-269`): all six declared plans are runnable here; the value is the launch's observation, cross-checked against the durable row.
- The deprecated `runnableWorkTypeRefusal` call site at the old `worker.ts:1775` is gone; the bridge definition itself stays in core for slice D's integrator call sites (`worktype-plan.ts:246-273`), which is A's documented sequencing decision.

### B4 — `resumeWaiting` revalidation (`human-wait.ts`, `attempt-launch.ts`)

- **Primary check** — `human-wait.ts:498-519` `createWaitContinuation.resume` calls `launch.revalidateWorkType(attempt.id)` **after** the existing wait/decision/attempt guards and **before** `waits.resumeFromHuman`. This is the only moment the attempt is still `waiting-human` and the wait still `open`: a refusal leaves both exactly as they were — no settlement, no task move, no new attention reason — and the delivery pass records the admitted answer as `unknown` through its existing path (`decision-delivery-unknown` artifact, `decision-delivery.ts:1312-1315`).
- **The read itself** lives on the launch surface (D3): `attempt-launch.ts:625-686` `revalidateWorkTypeAgainstTask` reads the attempt (durable) and the task (graph), then applies, in order, `workTypePlanRefusal(durable)` → graph read → `workTypePlanMismatch(durable, task.workType, task.workTypeProblem)`; `:1327-1372` `revalidateWorkType(attemptId)` is the read-only public method (`AttemptLaunch` interface method `:441-462`, exported `AttemptWorkTypeRevalidation` type `:214-231`). It writes nothing and returns the same task read the continuation reuses.
- **Defense-in-depth** — `attempt-launch.ts:1433-1450` `resumeWaiting` moves the task read **above** the checkout requirement and revalidates before the worker is resolved, before any port is called. Placement chosen (recon r1 §4.3-A): the mismatch must not be masked by `no-worktree`, and the worker must never be asked to observe an attempt planned under a changed plan. A refusal here is the typed `CAPABILITY_UNSUPPORTED` with `details.reason`; it never settles and never moves the task (the module's `:43-47` rule).
- `resumeWaiting` continues with the same task observation (one `graph.get`, not two) and the same wait/session/decision/identity checks.

### B5 — tests

- **New** `tests/attempt-work-type.test.mjs` (8 tests, `:125`–`:323`): migration is additive/nullable and its CHECK/DDL are the **frozen literal** (`:125`, slice-B review F3); factory version validation (`:149`); fresh DB accepts the six values + NULL and the CHECK refuses a seventh (`:163`); upgrade keeps every pre-existing row, reads legacy rows as absent, accepts new plan rows, journal tail (`:210`); store round-trip of all six + absent (`:254`); plan write into a non-migrated DB is a typed `schema-missing` while a pre-T09 claim keeps writing (`:282`); schema assertion (`:304`); allocator-tail/colliding-version refusal (`:323`).
- **`tests/work-finish.test.mjs`** (granted rewrite, `:311`–`:1370`): the old "only code is runnable" pin became "all six runnable + malformed refused by plan revalidation" (`:311`); the old "non-code refused before the claim" test became "non-code runs the isolated-session plan and the plan is recorded on the attempt and the report" (`:508`); added "durable-vs-admission plan mismatch is refused before the session" (`:545`); `code`/absent durable-plan assertions (`:582`); the composed F1 regression (`:1355`) now flips the reserved metadata **between the routing's read and the launch's read** (the exact mutable-metadata window) and asserts the worker's typed mismatch, no session, no settlement, one attempt/worktree row, task moved only to `assigned`. The malformed-marker composed test (`:1370`) stays green unchanged. The integrator non-code tests at the old `:748`/`:805` were **deliberately not touched** — they assert slice D's pre-flip behaviour and D owns that change (D7).
- **`tests/claim-saga.test.mjs:1462-1588`** (section H): claim writes the named plan (all six + absent); malformed claim work type is `invalid-input` before any write; **placement pin** that the claim decides the plan before the base pin/checkout and that `recover` revalidates before recreating the attempt (with the honest note that the refusal branch is unreachable through today's data — mutation-checked manually, §5); recovered step 3 re-derives and records the observed plan; recovery refuses an unreadable work type before creating the attempt.
- **`tests/worker-flow.test.mjs:863-908`**: a non-Git plan runs the same session path but **never** calls the gate port (all five non-Git types), its report carries `workType`/`plan`, and a `code` control still runs the gates; the fixture store now carries the allocated plan migration.
- **`tests/attempt-launch.test.mjs:351-616`**: `revalidateWorkType` accepts an agreeing plan read-only; refuses a changed plan and unreadable work types with the typed `details`; fails closed on missing attempt/graph/store; `resumeWaiting` revalidates before the worker and before the no-worktree refusal, and lets an agreeing plan through to the worker resolution (positive control).
- **`tests/human-wait-lifecycle.test.mjs:482-670`**: the continuation revalidates before `resumeFromHuman` (observed order), a mismatch leaves the attempt `waiting-human` / wait `open` / nothing resumed, and a launch surface that throws or lacks the method refuses with `ADAPTER_UNAVAILABLE` instead of resuming blind.
- **`tests/review-reject-continuation.test.mjs:158-700`**: the R-81 successor inherits the reviewed attempt's durable plan (so a non-Git reject→successor→resume does not mismatch) and a legacy reviewed attempt yields an absent successor plan.\n- **`tests/admission-routing.test.mjs:906-960`** (delta, slice-B review F2): the routing's `ClaimCommand` carries a readable `research`/`code` work type, an absent type stays absent, and an unreadable `workTypeProblem` marker is deliberately not passed (the composed precheck owns that refusal). Mutation M5 proves the tests can fail.

## 3. Commands and exit codes (final state, after the last edit + rebuild)

Preamble for every command:

```powershell
$env:PATH = 'C:/Users/Dmitry/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;' + $env:PATH
$env:TEMP = 'C:\Users\Dmitry\AppData\Local\Temp'; $env:TMP = $env:TEMP
$env:npm_execpath = 'C:/Users/Dmitry/AppData/Roaming/npm/node_modules/pnpm/bin/pnpm.mjs'
cd H:\Repo\DSH-MyWork
```

| # | Command | Exit | Observation |
|---|---|---|---|
| 1 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` (final) | **0** | 15 projects; log `.tmp/t09-b-build-final.log` |
| 2 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs typecheck` | **0** | 15 packages; log `.tmp/t09-b-typecheck.log` |
| 3 | `node scripts/run-tests.mjs tests/attempt-work-type.test.mjs tests/work-finish.test.mjs tests/claim-saga.test.mjs tests/worker-flow.test.mjs tests/attempt-launch.test.mjs tests/human-wait-lifecycle.test.mjs tests/review-reject-continuation.test.mjs` | **0** | tests **144** / pass **144** / fail 0 / cancelled 0 / skipped 0; log `.tmp/t09-b-focused-final.log` |
| 4 | `node scripts/run-tests.mjs` over the 70-file affected wide set (worker-*, attempt-*, claim-*, human-wait-*, admission-*, review-*, gates-*, operator-*, task-stop-*, recovery-*, worktree-*, decision-delivery, late-refusal-observability, operation-id-budget, auto-review-deny-only, production-review-evidence, work-type-plan, work-finish, boundaries, evidence) | **0** | tests **748** / pass **748** / fail 0 / cancelled 0 / skipped 0; log `.tmp/t09-b-wide.log` (136.9 s) |
| 5 | Baseline affected suites before the final state: attempt-launch+claim-saga+worker-flow+worker-failure, and worker-restart+attempt-binding+human-wait-lifecycle+attempt-waiting-human+human-wait-composed | 0 / 0 | 79/79 and 48/48 |
| 6 | Cross-slice pin suites (informational): `tests/app-store`, `model-request`, `instance-migration`, `human-decision` | **0** | 80/80 today — see §5 D10: they will flip when slice D wires the four new migrations |

Every test run above was executed under the cross-agent gate lock (`node .tmp/gate-lock.mjs acquire/release --owner impl-exec`); two runs failed with `missing build output` only because a **concurrent** build cleaned another agent's `lib/` — they were re-run under the lock and are green (this is the documented shared-tree hazard, not a code failure).

## 4. Evidence excerpts

### 4.1 Focused suite (final)

```
ℹ tests 144
ℹ pass 144
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 8763.25
FOCUSED_FINAL_EXIT=0
```

### 4.2 Wide batch

```
ℹ tests 748
ℹ pass 748
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 136887.433
WIDE_EXIT=0
```

### 4.3 Mutation checks (the tests can fail; every built file was restored byte-for-byte)

Each mutation edits the **built** bundle, runs the targeted suite, and restores the file from the in-memory copy; the SHA-256 before and after the restore is printed and equal in every case.

| # | Mutation | Targeted suite | Result | Restore |
|---|---|---|---|---|
| M1 | `packages/controller/lib/index.js`: human-wait primary gate disabled (`if (false && !revalidated.ok) …`) | `human-wait-lifecycle` | **exit 1**: `✖ T09: a plan mismatch leaves the attempt waiting-human, the wait open, and resumes nothing` (10 pass / 1 fail) | SHA before = after `66D3D634…07C4D` |
| M2 | `packages/execution/lib/index.js`: worker durable-vs-admission cross-check disabled (`const planMismatch = void 0`) | `work-finish` | **exit 1**: `✖ a plan mismatch between the durable attempt and the admission is refused before the session` (27 pass / 1 fail) | SHA before = after `6A2BA0EA…175CF` |
| M3 | `packages/execution/lib/index.js`: gates run for non-Git plans (`if (false && …integration !== "git-merge")`) | `worker-flow` | **exit 1**: `✖ a non-Git plan never runs the workspace gates, and its report carries the plan` (25 pass / 1 fail) | SHA before = after `6A2BA0EA…175CF` |
| M4 | `packages/execution/lib/index.js`: successor drops the inherited plan (`...{}`) | `review-reject-continuation` | **exit 1**: `✖ T09: the successor inherits the reviewed attempt's durable work type …` (12 pass / 1 fail) | SHA before = after `6A2BA0EA…175CF` |

The final focused run in §4.1 was executed **after** all four restores, on the restored build. Delta mutations M5/M6 are in the "Delta fixes (B-review)" section below; they were restored byte-for-byte as well (controller bundle SHA before = after `F0A1DA09…ADF2`).

### 4.4 Source fingerprints of the files this slice changed (`git hash-object`, final working tree)

```
1a588c8e29d8364a55db64620cae963156499220  packages/execution/src/attempt-work-type.ts
3826a85fa807f370a7b9e2675dbb88bffba9d4a1  packages/execution/src/index.ts
a8f11386e011e9638b60bcbfda514ffd8a9a262d  packages/execution/src/store.ts
a38b4edfba3ff11b3fc96617f1ab75e2bc3254c4  packages/execution/src/service.ts
0d51c32dc4b994a82aec75e1eadd5d04eb1e269e  packages/execution/src/worker.ts
c6bc228193a4eb11ea4e1e4184efd3e0734c88a0  packages/execution/src/review-queue.ts
2c73c7cfa305ed441338798e2549a1c2bab8bd9e  packages/controller/src/attempt-launch.ts
3e59979e1c28a54bfff935cff9a76736b5020684  packages/controller/src/human-wait.ts
42ce90ab6bc675c4599075a466aeff930db1565c  packages/controller/src/admission-routing.ts
702bab8692384bbe3d7dffca9ecc8e84ab0ea770  tests/attempt-work-type.test.mjs
cd9ae690a6613e4854fbac26b81c08b739f6deee  tests/work-finish.test.mjs
a08a20d24deee3a1848b128a4acd785832c40cca  tests/claim-saga.test.mjs
c041b0056afdb2211470d262a11b7fcf9bd4acef  tests/worker-flow.test.mjs
0c12f3ecb1e04ccae20afabf6a9d514f13e19065  tests/attempt-launch.test.mjs
e7fe0709ab4648553af71f703cafbc8318c8dce9  tests/human-wait-lifecycle.test.mjs
2fe03f533a5cfe560297462cfc004ad2ea4a4159  tests/review-reject-continuation.test.mjs
```

`git diff --stat` over these files at the freeze: 14 tracked files, **+1398 / −167**, plus two new files (`attempt-work-type.ts` 5.2 KB, `attempt-work-type.test.mjs` 15.1 KB). After the delta round the same set (plus `tests/admission-routing.test.mjs`, now extended) is **+1660 / −199** — the growth is the delta fixes below **plus** slices D/E's in-flight edits in `index.ts`, `review-queue.ts` and `work-finish.test.mjs`, which are not this slice's and are not claimed here.

## 5. Deviations and decisions the reviewer should target

**D1 — `admission-routing.ts` scope extension (Lead-approved).** On the composed path the §9 claim that **creates** the attempt is issued by `admission-routing.ts` `route()`, from the graph answer it already read for the revision. Without passing the work type there, every routed attempt would record `NULL` (⇒`code`) and the worker's durable-vs-admission cross-check would refuse every non-Git attempt — i.e. non-Git execution could never run. Edit: `admission-routing.ts:348-359` `workTypeOf(answer)` (only a readable value; the projection's `workTypeProblem` marker is deliberately **not** passed, so the composed precheck remains the typed refusal for it) and `:561`/`:598-602` the `ClaimCommand` spread. Routing behaviour is otherwise unchanged. **Delta (review F2):** the pass now has a focused, mutation-killable test — `tests/admission-routing.test.mjs:906-960` asserts a readable type reaches `ClaimCommand.workType`, an absent type stays absent, and the unreadable marker is deliberately not passed; mutation M5 (spread removed) makes it red.

**D2 — `review-queue.ts` scope extension (Lead-approved).** The R-81 successor attempt is created directly by `review-queue.ts` (`:2673-2705`), and it had no plan — a non-Git task whose review is rejected would resume a successor whose durable plan is `code` while its admission carries the real type, and the worker cross-check would refuse it. The successor now inherits the reviewed attempt's durable `workType` (one `readAttempt` in the same transaction; absent stays absent for legacy rows). Focused assertion in `tests/review-reject-continuation.test.mjs:671` (mutation M4 proves it can fail).

**D3 — the primary `resumeWaiting` revalidation is delegated to the launch surface (Lead-approved option b).** `createWaitContinuation` is composed in `app.ts` (forbidden to this slice and owned by D3) with no task-graph dependency. Rather than leaving the primary check dead in production until slice D wires one, the check lives as a read-only `AttemptLaunch.revalidateWorkType(attemptId)` method (`attempt-launch.ts:625-686`, `:1327-1372`) which already holds the store and the graph; `human-wait.ts:511-518` calls it **before `resumeFromHuman`**, and `resumeWaiting` reuses the same helper as defense-in-depth. No `app.ts` change was needed. Reviewer target: is delegation acceptable, or should `WaitContinuationDeps` grow a `graph` dep wired by D? The ordering semantics the plan requires (attempt stays `waiting-human`, wait `open`, delivery `unknown`) are asserted directly.

**D4 — the plan INSERT is conditional on a named work type.** `insertAttempt` keeps the pre-T09 statement when no plan is named (`store.ts:390-437`). This is the documented `absent ⇒ code` back-compat rule and it keeps every existing caller/database working without the additive migration; a claim that names a plan and a database that lacks the column gets the typed `schema-missing` (not a misleading "already leased"). The plan is still written by the same INSERT that mints the attempt whenever one is decided.

**D5 — `recover`'s `create-attempt` re-derives the plan from the observed task.** A crash between §9 step 2 and step 3 leaves no attempt row and no durable plan; the graph observation is the only source, so recovery decides from it (with the same unreadable/unrunnable refusals) and records it on the attempt it recreates. This is the one place the plan is decided at recovery time, and it is documented in `service.ts:1740-1759`.

**D6 — the plan-refusal branch is unreachable through today's data.** Every declared plan's execution is `isolated-session`, so `workTypePlanRefusal` refuses nothing and the saga's refusal branch cannot be driven from data. It is a real guard, not a comment: its placement (before the base pin and checkout) is pinned by the source-order test `tests/claim-saga.test.mjs:1505`, its shape is unit-tested in `tests/work-type-plan.test.mjs`, and the zero-write property of the reachable refusal (unreadable work type on recovery) is asserted behaviourally (`claim-saga.test.mjs:1566`). A mutation that flips this deployment's runnable executions is **not** included because the built-array mutation would also make the "all six runnable" tests fail rather than isolating the branch; the reviewer may want a dedicated negative control when a second execution plan is appended. **Delta (review F4):** the test comment no longer claims such a mutation exists; it now states the omission and why, and the pin additionally asserts the refusal precedes §9 step 1's `insertIntent(tx, intent)` (the half the reviewer confirmed only by reading).

**D7 — `tests/work-finish.test.mjs` rewrites (Lead-granted).** The file's old pins asserted the accepted-milestone behaviour ("only code runs"); this slice's contract flips them. Changed assertions are exactly: the runnable pin (`:311`), the non-code-refusal test replaced by the non-code-runs test (`:508`), the composed non-code-refusal test replaced by the composed plan-mismatch regression (`:1355`), and additive durable-plan assertions in the code/absent test (`:582`). The integrator non-code tests at the old `:748`/`:805` (non-Git integration admission/finalize refusals) are **unchanged and still green** — they are slice D's to flip when the non-Git integrator lands; changing them here would have claimed D's behaviour. No other test in the file was weakened.

**D8 — worker report body gains `workType` and the full `plan`.** Additive fields read from the durable attempt row (`worker.ts:900-930`). No schema/field pin exists for `WORKER_REPORT_SCHEMA` in the tree (verified by grep), so this is additive data, not a contract change.

**D9 — the worker refuses a durable/admission mismatch without settling.** The attempt was claimed, not run; settling it here would be the "refused launch is not a failed attempt" rule's inverse. The row is left to the §49 reaper, exactly as `AttemptLaunch` leaves a refused launch. The attempt's plan is read from the **durable** row for gates and report, never from the admission.

**D10 — cross-slice handoffs and expected reds (not defects of this slice).** (a) **Plan-scoped review admission (B-review F1, record only).** At the B freeze a completed non-Git attempt could not be admitted to review: the worker deliberately writes no `gate-result` for a non-`git-merge` plan (§B3), while `review-queue.requestReview` still required a non-empty passing gate set — stranding five of the six types in `awaiting-review`. The relaxation is **slice E's**, Lead-approved and **commit-pending** in the live tree (`review-queue.ts:2159-2162`: `plan.integration === 'git-merge'` keeps the strict gate requirement; a non-Git plan admits with `gates: []`, with its negative control in `tests/review-queue.test.mjs`; E owns that file, not this slice). **B's worker gate skip is coherent only with that fix — the two must land together.** (b) **Migration wiring (four, not three).** Slice D wires the four new migrations of plan §D3 into `app.ts`: `attempt-work-type`, `work-acceptance-gate`, `artifact-publish`, `integration-work-types`. Until `createAttemptWorkTypeMigration` is wired, the **composed** application cannot claim a task whose work type is readable and non-`code` (the claim INSERT names the plan and the column is absent → typed `schema-missing`), so composed non-Git E2E (slice E) depends on D's wiring; after wiring, the migration-count/list pins (`app-store.test.mjs:92/102`, `instance-migration` without-set/count, `scripts/smoke.mjs` counts, `model-request` slice tail) flip and are D/E's to update. Today those pins are green (80/80). (c) **Composed E2E:** D/E should cover a review-reject successor for at least one non-Git type if the harness allows it cheaply — successor plan inheritance is unit-tested and mutation-proven (M4), but the composed reject→successor→resume path is not driven end-to-end yet.

## Delta fixes (B-review)

Delta round after `.work/plan-v0.3/evidence/t09-full-2026-11-08/B-review.md` (verdict PASS WITH FINDINGS). The reviewed freeze is `.tmp/reviews/B.patch`; the live working tree now also carries slices A/C/D/E in flight. Scope of this round: exactly the six findings below, no other slice's files edited (the one transient touch of `tests/work-finish.test.mjs` for F5 was reverted and the assertion moved into `tests/attempt-launch.test.mjs`, because D is editing that file in parallel). Status after the round: `READY_FOR_REVIEW (fixes applied)`.

| Finding | Disposition | Evidence |
|---|---|---|
| **F1 MAJOR (record only)** — at the B freeze a completed non-Git attempt could not be admitted to review: the worker skips workspace gates for non-`git-merge` plans (§B3), while `review-queue.requestReview` still required a non-empty passing gate set, so five types stranded in `awaiting-review`. | **RECORD ONLY — not a B source defect.** The plan-scoped review-admission relaxation is **slice E's**, Lead-approved and **commit-pending** in the live tree (`review-queue.ts:2159-2162`: `plan.integration === 'git-merge'` keeps the strict gate requirement; a non-Git plan admits with `gates: []`; negative control in `tests/review-queue.test.mjs`, E-owned and not edited here). **B's worker gate skip is coherent only with that fix; the two must land together.** Recorded in D10 and §6. | `review-queue.ts:39-40,2159-2162`; `tests/review-queue.test.mjs` (E's). |
| **F2 MINOR** — the D1 admission-routing pass of `task.workType` into `ClaimCommand` had no test; a mutation dropping the spread stayed green. | **FIXED.** Two focused tests appended to `tests/admission-routing.test.mjs:906-960` using the suite's existing `claimsDouble`/`graphDouble` fixtures: a readable `research` reaches `ClaimCommand.workType`; explicit `code` travels; absent stays absent; the unreadable `workTypeProblem` marker is deliberately **not** passed (the composed precheck owns that refusal). Mutation M5 (built routing spread removed) makes both tests red. | `.tmp/t09-b-delta-m5.log` (2 fail / 30 pass); mutation table below. |
| **F3 MINOR** — `ATTEMPT_WORK_TYPE_CHECK` was recomputed from mutable `WORK_TYPES`, so the "frozen" migration was not frozen for fresh DBs, and a future widening migration (`replaceOnce` on the literal) would not find its old literal. | **FIXED.** `attempt-work-type.ts:60` is now a **frozen six-name literal** (`ATTEMPT_WORK_TYPE_CHECK`), `:69` builds the DDL from it, and the docblock names the widening recipe. `tests/attempt-work-type.test.mjs:125` pins the literal **and the whole DDL verbatim** and keeps a derivation test that the literal still equals `WORK_TYPES` today — an append fails the test until a widening migration is written. | test `attempt-work-type.test.mjs:125-160` green in the delta focused batch. |
| **F4 MINOR** — `tests/claim-saga.test.mjs:1512-1513` cited a mutation that report §5 D6 says does not exist. | **FIXED.** The comment now states that no such mutation is included and why (it would also break the "all six runnable" tests, so it would not isolate the branch); the pin additionally asserts the refusal precedes §9 step 1's `insertIntent(tx, intent)`, closing the half the reviewer had confirmed only by reading. | `tests/claim-saga.test.mjs:1505-1529` green in the delta focused batch. |
| **F5 NIT** — the precheck unreadable refusal lost the task identity the pre-plan refusal carried (`details.taskId`, `details.workTypeProblem`); precheck/launch records have no `details`, so the message is the only carrier. | **FIXED.** `attempt-launch.ts:1626-1655` builds both refusals task-scoped: the unreadable message is `task "<id>" carries an unreadable work type…` with `details {taskId, workTypeProblem}`; the plan-unrunnable path adds `details.taskId`. New focused test `tests/attempt-launch.test.mjs:624` (precheck names the card for both a marker and a malformed value; all six readable types still pass). Mutation M6 (built message loses the task id) makes it red. | `.tmp/t09-b-delta-m6.log` (1 fail / 18 pass); mutation table below. |
| **F6 NIT** — the report said slice D wires "three" new migrations; plan §D3 lists **four**. | **FIXED.** D10 now names all four (`attempt-work-type`, `work-acceptance-gate`, `artifact-publish`, `integration-work-types`) and the pin expectation that follows. | §5 D10 below. |

### Delta verification (all under the cross-agent gate lock; lock released immediately afterwards)

| # | Command | Exit | Observation |
|---|---|---|---|
| D1 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` (delta tree) | **0** | 15 projects; log `.tmp/t09-b-delta-build.log` |
| D2 | `node scripts/run-tests.mjs` over the delta-focused set: `attempt-work-type`, `claim-saga`, `worker-flow`, `attempt-launch`, `human-wait-lifecycle`, `review-reject-continuation`, `admission-routing` (7 files) | **0** | tests **149** / pass **149** / fail 0 / cancelled 0 / skipped 0; log `.tmp/t09-b-delta-focused2.log` |
| D3 | `node scripts/run-tests.mjs tests/work-finish.test.mjs` (informational: D is editing this file and `app.ts` in parallel) | **1** | tests 29 / pass 25 / fail 4 — the four reds are **slice D's in-flight non-Git integrator/app-wiring tests** (`a non-Git work type is admitted on its publication plan`, `an unsuitable integration mode…`, `finalize refuses a non-code finalize…`, `the production application always composes…`); the slice-B assertions inside the file pass. Log `.tmp/t09-b-delta-work-finish.log`; the same four are the only failures in the pre-delta 177-test run `.tmp/t09-b-delta-focused.log`. Not edited by this round. |
| D4 | Mutation M5 (routing spread removed) + M6 (unreadable message loses the task id) | 1 / 1 | red-then-restored byte-for-byte; controller bundle SHA before = after `F0A1DA09…ADF2`; details in the table below. |

### Delta mutations (built bundles, restored byte-for-byte)

| # | Mutation | Targeted suite | Result | Restore |
|---|---|---|---|---|
| M5 | `packages/controller/lib/index.js`: the routing's `ClaimCommand` loses `workType` (`...workType === void 0 ? {} : { workType }` removed) | `admission-routing` | **exit 1**: `✖ T09: the §9 ClaimCommand carries the task's readable work type` + `✖ T09: an explicit code type travels, an absent type stays absent, and an unreadable marker is not passed` (30 pass / 2 fail) | SHA before = after `F0A1DA09…ADF2` |
| M6 | `packages/controller/lib/index.js`: the precheck unreadable message loses the task identity | `attempt-launch` | **exit 1**: `✖ precheck refuses an unreadable work type and names the card an operator must repair` (18 pass / 1 fail) | SHA before = after `F0A1DA09…ADF2` |

### Delta source fingerprints (`git hash-object`, live tree after the round)

```
7508b207fdbc1febe29e12c2704b2e37ffa46014  packages/execution/src/attempt-work-type.ts   (F3)
540f3af0ecdb6250869b597e3461a3454b5cfaa4  packages/controller/src/attempt-launch.ts     (F5)
946e88d4441549dc10b4e51231a0609adfd427cd  tests/attempt-work-type.test.mjs              (F3 test)
c30221ed5e0d7f8a502412a9d23e6350d7d747fe  tests/claim-saga.test.mjs                     (F4)
ce4d2d45dfd388f9e3f1b11a103cb0371e2a181d  tests/attempt-launch.test.mjs                 (F5 test)
67a1aa65597456879b3fbad026576e10e7dd585d  tests/admission-routing.test.mjs              (F2 tests)
```

Untouched by this round (hashes unchanged from §4.4): `store.ts`, `service.ts`, `worker.ts`, `human-wait.ts`, `admission-routing.ts` sources. Shared and drifted by other slices' in-flight edits, not claimed here: `index.ts` (D's `integration-schema` exports), `review-queue.ts` (E's plan-scoped review admission), `work-finish.test.mjs` (D's non-Git integrator tests; slice-B content inside unchanged).

### Gate fix (full-check delta)

The Lead's final full `check` found exactly one failure, on this slice's migration surface: `tests/attempt-waiting-human.test.mjs:93` ("T07-B: a deployed database is rebuilt in place — rows, children, indexes and keys survive") compared **whole** `attempt` rows, and the rebuilt table now carries slice B's additive `work_type` column, so the rows read `work_type: null`. Fixed narrowly in that test (**15 insertions / 1 deletion**, test-only, no source change, no other agent's file touched): the whole-row comparison now expects `work_type: null` on the migrated legacy rows (with a comment that it is slice B's additive column and the documented `absent ⇒ code` rule), and the additive column is asserted separately — present in `PRAGMA table_info(attempt)` and `NULL` on every migrated row — so the schema change is visible instead of normalized away. The test's intent (rows/children/indexes/keys survive the rebuild) is unchanged and no other assertion was weakened; no other whole-row `attempt` snapshot exists in the file (the remaining `SELECT * FROM attempt` reads assert individual fields).

Verification under the gate lock: `node scripts/run-tests.mjs tests/attempt-waiting-human.test.mjs tests/attempt-work-type.test.mjs tests/claim-saga.test.mjs` → **exit 0**, tests **62** / pass **62** / fail 0 / cancelled 0 / skipped 0 (log `.tmp/t09-b-gatefix.log`); lock released immediately afterwards. Tree is ready for the Lead's full-gate rerun.
## 6. Boundaries / limitations stated honestly

- **No composed non-Git execution yet.** The composed root does not carry the new migration (`app.ts` is D's) and the non-Git integrator/publish/acceptance runtime is C/D/E's. This slice proves the durable plan + launch/worker/resume revalidation at the execution seam and in the composed admission for the race path, not a non-Git `done`. **Additionally (B-review F1):** at the B freeze a completed non-Git attempt also could not be admitted to review because the review admission still required gate-results the worker no longer writes; the plan-scoped relaxation is slice E's, Lead-approved and commit-pending (D10a), and the two changes are only coherent together.
- **`resumeWaiting` positive path** (worker observation started) is exercised only as far as the worker resolution in this slice's focused tests; its end-to-end continuation is the delivery/human-wait composed path owned by T08-C and re-verified in the wide batch (`human-wait-composed`, `decision-delivery`, `worker-restart`).
- **No full `node … check`** (Lead's final gate). No smoke/pin edits. No commit/push.
- **No live profile / task board / plan / README touched.** All logs live under gitignored `.tmp/`.
- **Shared-tree concurrency:** two test runs were invalidated by another agent's concurrent build cleaning `lib/` (`missing build output`); they were re-run under the cross-agent gate lock and are green. The final evidence is the locked run.

## 7. Reviewer targets (most likely to be wrong)

1. `store.ts:383-437` — the conditional INSERT + typed `schema-missing`; check that no accepted caller silently loses its plan and that a plan write into an old DB is diagnosable (migration name in the message).
2. `worker.ts:1880-1897` (call at `:1890`) — mismatch authority semantics: durable row vs admission observation, refusal **without settlement**, and that a same-plan pair (`code` vs absent) is accepted both ways.
3. `attempt-launch.ts:1433-1450` — `resumeWaiting` ordering: task read moved above the checkout requirement, one read reused, worker never resolved on refusal; the negative control is the no-worktree case.
4. `human-wait.ts:498-519` — primary gate placement before `resumeFromHuman` and the delivery-`unknown` consequence; whether D3's delegation is the right shape vs a new `graph` dep.
5. `service.ts:1740-1759` — `recover` re-derivation of the plan from the observed task (the only place a plan is decided at recovery time) and its unreadable refusal.
6. `admission-routing.ts:348-359/598-602` — only readable work types are passed; the unreadable marker is still refused by the composed precheck.
7. `review-queue.ts:2681/2705` — successor plan inheritance; check it cannot copy a plan across tasks (it reads `stored.attemptId`, the reviewed attempt of the same task).
8. `worker.ts:1500-1515` — gates skipped for every non-`git-merge` plan; check the negative control (code still runs them) and that no non-Git gate evidence is fabricated.
9. `tests/work-finish.test.mjs:1355` — the composed F1 regression: verify the graph flip really lands between the routing read and the launch read (it flips in `claim()`), and that the assertions are the race's, not a weaker proxy.
10. `tests/work-finish.test.mjs:311/508/545/582` — the four rewritten pins: confirm none of the other 24 tests in the file was weakened (the wide batch includes the file; A's cross-slice reds are gone).
11. `attempt-launch.ts:1626-1655` + `tests/attempt-launch.test.mjs:624` — the F5 task-scoped refusal: `code`/`reason` unchanged, `details.taskId`/`details.workTypeProblem` present on the unreadable path, message names the card; mutation M6.
12. `tests/admission-routing.test.mjs:906-960` — the F2 pass of the task's readable work type into `ClaimCommand`, with the unreadable marker deliberately not passed; mutation M5.
13. `attempt-work-type.ts:60/69` — the F3 frozen six-name literal and the verbatim-DDL pin: confirm a future vocabulary append must add a widening migration instead of recomputing this DDL.

---

**Status: READY_FOR_REVIEW (fixes applied)** — freeze evidence: final workspace build exit **0**, workspace typecheck exit **0**, focused slice batch **144/144** exit **0**, affected wide batch **748/748** exit **0**, four mutation checks red-then-restored byte-for-byte. Delta round (B-review F1–F6): build exit **0**, delta focused batch **149/149** exit **0**, two further mutation checks red-then-restored byte-for-byte; the only red file is `tests/work-finish.test.mjs`, whose four failures are slice D's in-flight non-Git integrator/app-wiring tests (25/29 pass; slice-B assertions inside pass) — not edited by this round. Gate-fix round (full-check failure): test-only 15/1 change in `tests/attempt-waiting-human.test.mjs` (whole-row snapshot now includes slice B's additive `work_type: null`, with a separate column assertion), `tests/attempt-waiting-human` + `attempt-work-type` + `claim-saga` = **62/62** exit **0** — tree ready for the Lead's full-gate rerun. No acceptance is issued here; the cross-slice handoffs are enumerated in §5 D10, the "Delta fixes (B-review)" section and §6. No commit, no push.
