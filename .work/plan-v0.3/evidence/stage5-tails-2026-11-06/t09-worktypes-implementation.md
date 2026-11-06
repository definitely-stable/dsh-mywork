# T09 code milestone — work types and finish criteria: implementation evidence

**Card:** plan 26 slice B (T09, ADR028) — shared task `task-2`.
**Base:** `974009b91b85fb3277a4961a611fa02ca34f0c0a` (`stage5/board-surface`, tracked tree clean at start).
**Head:** working tree only — **no commit, no push, no branch** (as ordered).
**Status:** `READY_FOR_REVIEW` — independent review returned **PASS WITH FINDINGS**; the MAJOR (F1) and all MINORs are addressed in §9 (review fixes). Not an acceptance verdict.
**Author:** `impl-worktypes` (execute mode). This is not an acceptance verdict; review belongs to the independent reviewer.

Shared tree: sibling slices `impl-budget` (T05-C) and `impl-surface` (T10) edit the same working tree on disjoint files. Every build and test batch below ran under the cross-agent lock (`node .tmp/gate-lock.mjs acquire/release`) with `$env:TEMP`/`$env:TMP` set to `C:\Users\Dmitry\AppData\Local\Temp`. This report lists only files this slice changed; sibling edits visible in `git status` are not claimed here.

---

## 1. Dependency / baseline check

- `git rev-parse HEAD` → `974009b91b85fb3277a4961a611fa02ca34f0c0a` (the card's base; matches).
- `git status --short` at start → tracked tree clean; only pre-existing untracked `.work/plan-v0.3/**` planning artifacts and `.claude/`.
- No T09 dependency exists: T09 is a plan-26 slice, not blocked by T05-C/T10. The plan's accepted partial scope is plan 26 §B5: **six types declared, only `code` runnable, full T09 remainder open**. ADR028 read: `.work/architecture/DSH-My-Work-Architecture-v0.2-decisions.md:377-403`; plan slice: `.work/plan-v0.3/26-STAGE5-TAILS-2026-11-06.md:19-28,40-44,52`.
- Baseline fact re-verified before the change: `WorkType|FinishCriteria|FINISH_CRITERIA` = 0 matches in `packages/**/src`; `ARTIFACT_KINDS` was 13 values ending `gate-result`; `finalizeRow` had eight checks and never read the Artifact Store.
- Build baseline before edits: `corepack pnpm run build` exit 0 (recorded in session; final build re-run below).

## 2. What was done (B1–B6)

### B1 — contracts (`packages/contracts/src/worktype.ts`, new)

- `WorkType`: closed six, ADR028 order — `code`, `research`, `analysis`, `document`, `manual`, `non-git-ops`; `WORK_TYPES` frozen, `isWorkType` guard.
- `VerificationName`: closed name vocabulary (11 names, no executable/shell surface): `build, test, boundary, source-citation, claim-support, data-provenance, structure, terminology, link-check, operator-attested-checklist, command-receipt`. `VERIFICATION_NAMES` frozen. ADR028's prose "operator-attested checklist" is carried as the single token `operator-attested-checklist` (documented in the module).
- `IntegrationStrategy`: `git-merge | artifact-publish | manual-receipt | none`. `HumanAcceptance`: `on-integration | always`. `FinishCriteria { requiredEvidence: ArtifactKind[], verification: VerificationName[], integrationStrategy, humanAcceptance }`, closed over `FINISH_CRITERIA_FIELDS`.
- `FINISH_CRITERIA`: one frozen row per type, literal transcription of ADR028 (`worktype.ts:211`). `manual` keeps `manual-receipt` and `non-git-ops` keeps `worker-report`; the ADR's "(или `screenshot` / `build-log`)" alternatives are not expressible in the plan's flat `requiredEvidence` list (recorded as T09-remainder, not invented).
- `resolveFinishCriteria(workType)`: **total** — absent/unreadable ⇒ `FINISH_CRITERIA.code` (documented back-compat; plan 26 §B3).
- `FinishAcceptanceState` (`none|pending|answered|expired`), `FinishCriteriaFacts { present, acceptance }`, `FinishCriteriaPort { factsFor(taskId, attemptId, meta) }`.
- Additive `ArtifactKind`s appended after `gate-result`, in plan order: `design-doc`, `manual-receipt`, `command-receipt`, `web-citation` (`artifact.ts`); no stored value reinterpreted; SQL column is TEXT, no migration.
- Additive `Task.workType?: WorkType` (`task.ts`); additive code `FINISH_CRITERIA_UNMET` appended to `MYWORK_ERROR_CODES` (`operation.ts`, after `OPERATION_ID_REUSED`).
- Barrel: `contracts/src/index.ts` +1 line `export * from './worktype.ts'`.

### B2 — pure evaluator (`packages/core/src/finish-criteria.ts`, new)

- `evaluateFinishCriteria(workType | undefined, facts, meta): Result<FinishCriteria>` — pure; no store/clock/I/O.
- Refusal `FINISH_CRITERIA_UNMET` names **every** missing `ArtifactKind` (`details.missingEvidence`, in criteria order, message lists them) plus the missing human acceptance (`details.humanAcceptance { required, observed, missing }`), and carries `workType`, `requiredEvidence`, `verification`, `integrationStrategy`.
- `missingFinishEvidence` returns absent kinds only: a substituted kind never satisfies a requirement. `missingFinishAcceptance`: `always` needs `answered`; `on-integration` is carried by the integration approval the finalize already re-verifies.
- `RUNNABLE_WORK_TYPES = ['code']`; `isRunnableWorkType`; `runnableWorkTypeRefusal(workType)` → typed `CAPABILITY_UNSUPPORTED`, `details { workType, runnable: ['code'], reason: 'work-type-not-runnable' }`, message "…not runnable in this deployment…".
- `core/src/index.ts` +9 lines exporting the module (barrel change, disclosed below).

### B3 — work type in the runtime

- Beads adapter (`beads-adapter/src/adapter.ts:142`): reserved metadata key `mw.work_type` (same pattern as `mw.active_attempt`), projected onto `Task.workType` in `toTask`. Absent/`null`/`''` ⇒ absent (⇒ `code`). A **malformed** value is a per-card `Task.workTypeProblem` marker **(review F2 revision; it was a thrown `ADAPTER_UNAVAILABLE` before the fix)**: `list()` keeps the whole workspace readable, the card carries no `workType` (never silently `code`), and the admission paths refuse the marker with the typed `CAPABILITY_UNSUPPORTED`/`work-type-unreadable`. See §9 F2.
- `WorkerAdmission.workType?: WorkType` (`worker.ts:261`) with the documented absent⇒`code` rule; `requireAdmission` refuses a malformed value as `invalid-input` (`:636`).
- `attempt-launch.ts` carries `task.workType` on both admissions — ordinary launch (`:991`) and continuation/resume (`:1185`). **Scope extension granted by Lead** (file outside declared scopes).
- Integration admission (`integrator.ts:999`) reads the task before anything else and refuses a non-runnable type **before any Git read/landing/ledger insert**.

### B4 — done gating

- `IntegratorDeps.finishCriteria: FinishCriteriaPort` — **required** (`integrator.ts:649`), asserted at construction (`assertFinishCriteriaPort`, `:807`, `ExecutionError('invalid-input')`) exactly like the required `approval` port. No fallback: without the port the integrator does not build.
- `IntegrationCompositionDeps.finishCriteria` — required, asserted in `createIntegrationComposition` (`integration.ts:663`).
- In `finalizeRow`, **after the eight existing checks and before** `transition(taskId,'done')` (`integrator.ts:1676-1690`): read the task → resolve work type (absent⇒`code`) → non-runnable ⇒ typed `CAPABILITY_UNSUPPORTED` → `finishCriteria.factsFor(taskId, attemptId, meta)` → `evaluateFinishCriteria(...)` → refusal returns `Result` failure **before** the transition. The refusal writes nothing (no ledger `refusal` row either, per "refusal writes nothing") and moves nothing.
- Production provider `createEvidenceFinishCriteria` (`controller/src/integration.ts:572`), always wired in `app.ts:3081`:
  - `present` = distinct stored `ArtifactKind`s of **this attempt** plus task-level evidence that names no attempt (`SELECT DISTINCT kind FROM artifacts WHERE attempt_id = ? OR (task_id = ? AND attempt_id IS NULL)`);
  - `test-report` **projected** only when the integration's recorded gate run for the operation (fallback: task's newest operation row) has only `pass` verdicts — this build has no separate `test-report` writer (R-74: runs store `gate-result`), and the workspace gate run is its test evidence;
  - `acceptance: 'none'` — no `work-acceptance` HumanDecision exists in this build (T09-remainder); `code` does not need one, an `always` type would be refused;
  - store closed / evidence schema missing ⇒ typed `ADAPTER_UNAVAILABLE` (fail-closed, never "no evidence").
- `controller/src/index.ts` exports `createEvidenceFinishCriteria` + `EvidenceFinishCriteriaDeps` (my 4 lines; the file also carries sibling T10 edits — not mine).

### B5 — runnable capabilities

- **Composed path (review F1 fix):** `AttemptLaunch.precheck` refuses a non-runnable (or unreadable) work type **before the §9 claim**, so the composed admission writes no claim intent, inserts no attempt row, cuts no worktree/branch, records no `attempt_worktree` row, runs no session and moves no task. `launch`/`resume` repeat the same refusal for the narrow metadata-race window (the registered attempt is then left for the §49 reaper — stated design, see §9 F1). The regression is composed: it mounts `createMyWorkApplication`, ticks it with a `ready` card carrying `workType`/`workTypeProblem`, and asserts the durable absences.
- Worker `runAttempt` (`worker.ts:1775`): `runnableWorkTypeRefusal(admission.workType)` runs **before `saga.claim`** — for a **direct worker call**, no attempt row, no worktree/branch, no session, no graph transition for a non-code type (test asserts all four absences per type). This remains defense-in-depth behind the composed precheck.
- Integrator `admit` (`integrator.ts:999`) refuses before Git/ledger; `finalizeRow` refuses a non-code type (and an unreadable marker) even with all eight pre-T09 checks satisfied.
- Nothing else was made runnable: `RUNNABLE_WORK_TYPES` is pinned to `['code']`; `FINISH_CRITERIA` rows for the other five remain declared data.

### B6 — regressions and pins

- New `tests/work-finish.test.mjs` (**27 tests, 1307 lines total / 1217 non-blank**; review F7 corrected the original "912 lines" figure): contract table/resolver, evaluator (missing kinds, substitution, acceptance, all six rows, malformed work type F8), worker admission refusal + code/absent unchanged + malformed admission, Beads projection + malformed metadata marker + `list()` blast radius (F2), integrator E2E (done with facts; `FINISH_CRITERIA_UNMET` with missing facts; port failure propagation; non-code/marker admission refusal with zero Git calls/ledger rows; finalize refusal/completion), production provider behaviour + fail-closed, production wiring pin (source assertion on `app.ts`/`integration.ts`), **and the composed application regression (review F1)** mounting `createMyWorkApplication` and asserting the pre-claim refusal's durable absences.
- Updated pins: `tests/events.test.mjs` (30-code list + `FINISH_CRITERIA_UNMET`), `tests/evidence.test.mjs` (kinds now 17, append order, store accepts the four new kinds), `tests/gates-contract.test.mjs` (additive kind sequence), and every construction site of the now-required port: 6× `tests/integrator-*.test.mjs` (in scope), `tests/lib/integration-ledger.mjs`, `tests/operator-stop.test.mjs`, `tests/integration-composition.test.mjs` (+ required-port construction assertions), `tests/integration-resume.test.mjs`, `tests/integration-production.test.mjs` (last five **scope extension granted by Lead**).
- `worker-no-done` unchanged and still green (worker names no `done`; the new refusal names none either).
- Line-anchor extension (Lead-granted): `packages/controller/src/scheduler-events.ts:113` `integration.ts:127` → `:130` (three added type imports shifted the `finalized: 'dependency.closed'` literal). After the T09 review, sibling T10's own `latestIntegrationOperationsForTasks` import shifted the literal one more line; the same grant was used to re-pin it to **`:131`**, and both suites that re-derive anchors (`scheduler-events.test.mjs`, `integration-production.test.mjs`) were re-run green. If another slice adds a line above that literal, the anchor must move again — it tracks the tree.

## 3. Changed files (this slice only)

New:
- `packages/contracts/src/worktype.ts` (328 lines after §9 F3 doc fix)
- `packages/core/src/finish-criteria.ts` (185 lines after §9 F8 guard)
- `tests/work-finish.test.mjs` (1307 lines / 1217 non-blank, 27 tests)

Modified (mine; line anchors as of this tree):
- `packages/contracts/src/artifact.ts` (4 kinds + list), `packages/contracts/src/task.ts` (`workType?` + review-F2 `workTypeProblem?`), `packages/contracts/src/operation.ts` (`FINISH_CRITERIA_UNMET`)
- `packages/contracts/src/index.ts` (+1), `packages/core/src/index.ts` (+9) — barrel exports; **disclosed: outside the task's explicit file list, necessary to publish the new modules**
- `packages/execution/src/integrator.ts` (required port `:649`, assert `:807`, admission refusal `:999` + marker refusal, finalize gate `:1676-1700`)
- `packages/execution/src/worker.ts` (`workType?` `:261`, validation `:636`, refusal `:1775`)
- `packages/controller/src/integration.ts` (required dep `:235`, assertion `:663`, provider `:572`, wiring `:1201`) — the file also carries sibling T10 hunks (`operationsForTasks`), not mine
- `packages/controller/src/app.ts` (unconditional production provider `:3081`; import `:210`)
- `packages/controller/src/attempt-launch.ts` — **scope extension**; §B3 admission carry, and the **review-F1 composed precheck refusal** (`AttemptLaunch.precheck` calls `workTypeClaimRefusal` before the §9 claim; `launch`/`resume` repeat it for the metadata race)
- `packages/controller/src/index.ts` (+4 lines: factory + type export; file also carries sibling T10 edits) — **hot file, disclosed**
- `packages/controller/src/scheduler-events.ts` (`:113` anchor, now `:131`) — **scope extension**
- `packages/beads-adapter/src/adapter.ts` (`:142` key, `toTask` projection, `workTypeOf` projection; review-F2 marker instead of throw)
- Tests: `tests/events.test.mjs`, `tests/evidence.test.mjs`, `tests/gates-contract.test.mjs`, `tests/integrator-{admission,approval,commit,conflict,finalize,gates}.test.mjs`; **scope extension**: `tests/lib/integration-ledger.mjs` (+`fakeFinishCriteria`), `tests/operator-stop.test.mjs`, `tests/integration-composition.test.mjs`, `tests/integration-resume.test.mjs`, `tests/integration-production.test.mjs`.

No plan docs, README, §1.1, other evidence files, or sibling files were edited. No commit.

## 4. Commands and exit codes (verbatim)

All build/test batches under the cross-agent lock; `$env:TEMP='C:\Users\Dmitry\AppData\Local\Temp'`.

| Command | Exit | Observation |
|---|---|---|
| `node .tmp/gate-lock.mjs acquire --owner impl-worktypes --timeout 1800` | 0 | held for each batch, released in `finally` (`release` exit 0 every time) |
| `corepack pnpm run build` (first, after src) | 0 | 15 packages built; log `.tmp/build-worktypes.log` |
| `node scripts/run-tests.mjs tests/work-finish.test.mjs` (first run) | 1 | 18/23 pass; 5 failures were test-side assertion defects (frozen-array assertion, cross-bundle `strictEqual`, Beads binding state, revision baseline, app.ts pin counted the import line) — fixed in the test, see §6 |
| `node scripts/run-tests.mjs tests/work-finish.test.mjs` (after fixes) | **0** | **23/23 pass** |
| `node scripts/run-tests.mjs tests/events.test.mjs tests/evidence.test.mjs tests/gates-contract.test.mjs tests/worker-no-done.test.mjs tests/work-finish.test.mjs tests/integrator-{admission,approval,commit,conflict,finalize,gates}.test.mjs` | **0** | tests 98 / pass 98 / fail 0 (log `.tmp/tests-batch1-worktypes.log`) |
| `node scripts/run-tests.mjs tests/integration-composition.test.mjs tests/integration-resume.test.mjs tests/integration-production.test.mjs tests/operator-stop.test.mjs tests/task-resume-integration.test.mjs tests/integration-continuation.test.mjs tests/integration-gate-continuation.test.mjs tests/stage4-gate.test.mjs` | 1 (pre-fix) | 111/112; the only red was the stale scheduler-event anchor (behaviour green) |
| `corepack pnpm run build` then same batch incl. `tests/scheduler-events.test.mjs` after anchor fix (`tests/work-finish + scheduler-events + integration-production`) | **0** | tests 46 / pass 46 / fail 0 (log `.tmp/tests-anchor-worktypes.log`) |
| `corepack pnpm run build` (final) | **0** | log `.tmp/build-final-worktypes.log` |
| final wide batch: `node scripts/run-tests.mjs tests/work-finish.test.mjs tests/events.test.mjs tests/evidence.test.mjs tests/gates-contract.test.mjs tests/worker-no-done.test.mjs tests/integrator-*.test.mjs tests/integration-composition.test.mjs tests/integration-resume.test.mjs tests/integration-production.test.mjs tests/operator-stop.test.mjs tests/task-resume-integration.test.mjs tests/scheduler-events.test.mjs tests/boundaries.test.mjs tests/stage4-gate.test.mjs tests/integration-continuation.test.mjs tests/integration-gate-continuation.test.mjs` | **0** | **tests 252 / pass 252 / fail 0** (log `.tmp/tests-final-worktypes.log`) |
| **post-mutation** `corepack pnpm run build` | **0** | rebuild from source after every mutation restore; log `.tmp/build-postmutations-worktypes.log` |
| **post-mutation** same 21-file batch | **0** | **tests 252 / pass 252 / fail 0** (log `.tmp/tests-postmutations-worktypes.log`) |
| **§9 review fix — RED first:** `node scripts/run-tests.mjs tests/work-finish.test.mjs` against the pre-fix build | 1 | 25 tests: the two new **composed** tests red (`the decision was refused by the precheck: 0 !== 1`) — see §9 F1 |
| §9 fix build: `corepack pnpm run build` | **0** | log `.tmp/build-fixes-worktypes.log` |
| §9 fix: `node scripts/run-tests.mjs tests/work-finish.test.mjs` | **0** | **tests 27 / pass 27 / fail 0** (log `.tmp/tests-fixes-work-finish.log`) |
| §9 fix anchor re-pin: `corepack pnpm run build` + scheduler-events/integration-production/stage4-gate/work-finish/attempt-launch/worker-no-done | **0** | tests 73 / pass 73 (log `.tmp/tests-fixes-anchors.log`); after T10's shared-file import: anchor→`:131`, work-finish + scheduler-events + integration-production + stage4-gate → **0**, tests 56 / pass 56 (log `.tmp/tests-anchor131.log`) |
| §9 fix final: `corepack pnpm run build` (`FINAL_BUILD_EXIT`) | **0** | log `.tmp/build-final-fixes.log` |
| §9 fix final wide batch (22 files: the 21 above + `tests/attempt-launch.test.mjs`) | **0** | **tests 270 / pass 270 / fail 0** (log `.tmp/tests-final-fixes2.log`) |

Not run here (plan says separate at the final gate): full `pnpm run check` with external short TEMP. `pnpm run typecheck` was not run separately; all 15 packages' build (including `.d.ts` generation) exited 0 on the final build.

## 5. Negative controls (mutation evidence)

Method: mutate the **built artifact**, run the suite, restore the file, prove the restore by SHA-256 equality; final rebuild re-ran afterwards (exit 0). Each batch held the cross-agent lock for mutate→test→restore. Full logs: `.tmp/mutation-m1.log`, `m2`, `m3`, `m4`, `.tmp/mutation-f1-fix.log`; the two state probes were scratch scripts (`.tmp/` is gitignored) whose exact outputs are recorded here and were removed after use.

**M1 — remove the criteria gate from the built integrator** (`packages/execution/lib/index.js`: `if (!finishVerdict.ok) return fail(...)` → `if (false && ...)`).

- Mutated: `node scripts/run-tests.mjs tests/work-finish.test.mjs` → **exit 1**, 21/23, red: `done is impossible without the work type evidence: FINISH_CRITERIA_UNMET, task stays integrating` (`true !== false` at "the integration must not reach done") and `finalize refuses a non-code finalize and a missing-evidence finalize, and completes code`.
- State probe, same scenario with `present: ['diff']` (missing `test-report`):

```
GREEN   {"ok":false,"code":"FINISH_CRITERIA_UNMET","missingEvidence":["test-report"],
         "taskState":"integrating","revision":4,
         "transitions":[{"id":"T-1","to":"integrating"}],"doneTransitions":[],
         "ledgerState":"landed","ledgerRefusal":null,"finishFactsCalls":1}
MUTATED {"ok":true,"code":null,"missingEvidence":null,
         "taskState":"done","revision":5,
         "transitions":[{"id":"T-1","to":"integrating"},{"id":"T-1","to":"done"}],
         "doneTransitions":[{"id":"T-1","to":"done"}],
         "ledgerState":"done","ledgerRefusal":null,"finishFactsCalls":1}
```

This is the exact falsification the reviewer asked for: with the gate removed the task reaches `done`, its revision bumps 4→5, a `done` transition appears and the ledger row settles `done`; with the gate present the refusal leaves all of that untouched (only the admission's `approved→integrating` move, revision 4, ledger `landed`, no refusal row).

**M2 — disable missing-evidence detection** (`packages/core/lib/index.js`: `missingFinishEvidence` returns `[]`). Mutated suite → **exit 1**, 19/23; red: `the evaluator accepts code with its two evidence kinds and names every missing kind`, `a substituted artifact kind never satisfies a requirement (missing stays missing)`, `the evaluator requires an answered acceptance for an 'always' work type`, `every work type evaluates its own criteria through the same pure function`. Proves the "substituted kind ⇒ missing stays missing" property is carried by a test that can fail.

**M3 — disable the Beads work-type projection** (`packages/beads-adapter/lib/adapter-*.js`: `const workType = workTypeOf(row);` → `void 0`). Mutated suite → **exit 1**, 22/23; red: `the Beads adapter projects its reserved metadata key onto Task.workType` — after the §9 F2 fix that test asserts both the positive projection and the per-card `workTypeProblem` marker (values `'qa'`, `'research '`, `42`, object each produce the marker, and a two-card `list()` stays readable).

**M4 — remove the worker's non-code refusal** (`packages/execution/lib/index.js`: `if (notRunnable !== void 0) return fail(notRunnable, meta)` after `runnableWorkTypeRefusal(admission.workType)` → `void notRunnable`). Mutated suite → **exit 1**, 22/23; red: `a non-code work type is refused with the typed refusal before the claim is made` at "research must be refused" (`true !== false`): the non-code admission proceeded — the silently-executed code path the plan forbids.

**M-F1 (T09 review fix) — remove the composed precheck refusal** (`packages/controller/lib/index.js`, `AttemptLaunch.precheck`: `if (workTypeRefusal !== void 0) {` → `if (false && workTypeRefusal !== void 0) {`). Mutated suite (work-finish) → **exit 1**, 25/27, both composed regressions red: `composed admission refuses a non-code task before the claim…` at "the §9 saga wrote no intent" (`1 !== 0`) and the marker variant at the same assertion. Restore checked by SHA-256 (`MUT_F1_RESTORED=True`), rebuild after restore exit 0. This proves the composed regression is load-bearing on the pre-claim refusal.

**RED-before-fix evidence for F1** (`node scripts/run-tests.mjs tests/work-finish.test.mjs` against the pre-fix build): exit **1**, 23/25, both composed tests red at `the decision was refused by the precheck: 0 !== 1`. A composed state probe of the same scenario on the pre-fix bundle printed:

```
PRE-FIX  {"taskState":"assigned","taskRevision":2,"transitions":["T-1->assigned"],
          "claimIntents":1,"attempts":1,"worktreeRows":1,"prepareCalls":1,"runCalls":0,
          "routingEntries":1,"launchEntries":[["failed","CAPABILITY_UNSUPPORTED"]]}
POST-FIX {"taskState":"ready","taskRevision":1,"transitions":[],
          "claimIntents":0,"attempts":0,"worktreeRows":0,"prepareCalls":0,"runCalls":0,
          "routingEntries":0,"launchEntries":[["refused","CAPABILITY_UNSUPPORTED"],["refused","CAPABILITY_UNSUPPORTED"]]}
```

Restores: every mutation batch printed `M?_RESTORED=True` (SHA-256 of the built file equal to the pre-mutation hash). Final rebuild exit 0 and the final 270/270 run above confirm the tree is back to source truth.

## 6. Evidence excerpts

Contract table (test `FINISH_CRITERIA transcribes the ADR028 table literally…`): rows deep-equal the ADR028 transcription; all `requiredEvidence` ⊆ `ARTIFACT_KINDS`, all `verification` ⊆ `VERIFICATION_NAMES`, six pairwise-distinct verification sets, every row closed over exactly the four fields, frozen. `resolveFinishCriteria` total check: absent and `'nonsense'` → `code`, each of six → its row.

Worker refusal (`a non-code work type is refused…`): for each of `research, analysis, document, manual, non-git-ops` — `CAPABILITY_UNSUPPORTED`, `details.reason='work-type-not-runnable'`, and: attempt table count 0, `worktrees.prepareCalls` 0, `runtime.runs` 0, `graph.transitions` `[]`, no worker-report artifact. `code` and absent both run unchanged (1 attempt, 1 worktree, 1 session).

Integration admission (`a non-code work type is refused at the integration admission before any Git effect`): `CAPABILITY_UNSUPPORTED`, `git.calls` `[]`, `ledgerCount` 0, finish-criteria port never called, task still `approved`.

Finalize gating: missing evidence → `FINISH_CRITERIA_UNMET`, `details.missingEvidence ['diff','test-report']`, task `integrating` revision 4, no `done` transition, ledger `landed`, ledger `refusal null`; port failure → `ADAPTER_UNAVAILABLE` (not laundered into `done`); non-code finalize → `CAPABILITY_UNSUPPORTED`, task `integrating`; code finalize with facts → `done`.

Production provider: stored `diff`/`worker-report` of the attempt + task-level `design-doc` + projected `test-report` = present; another attempt's `manual-receipt` excluded; `acceptance 'none'`; red gate run ⇒ no `test-report`; closed store and store without the evidence schema ⇒ `ADAPTER_UNAVAILABLE`; `app.ts` source pin: `finishCriteria: createEvidenceFinishCriteria({ store: () => controller })` exactly once, and the composition asserts the required port at construction.

## 7. ГРАНИЦЫ (stated, not claimed)

- **Full T09 remains OPEN** (plan 26 §B5 boundary, 24-STAGE5-CONTINUATION §T09 remainder): five non-Git integrator paths, artifact-publish/manual-receipt runtime, non-git-ops no-worktree execution path, and the `work-acceptance` `HumanDecision` trigger + DB CHECK migration. This slice does not add them and does not claim them; no `work-acceptance` gate, no migration.
- Only `code` is runnable (`RUNNABLE_WORK_TYPES = ['code']`); the other five are declared contract rows refused with `CAPABILITY_UNSUPPORTED` at the composed precheck, the integration admission and the finalize (the worker's own pre-claim refusal remains as defense-in-depth).
- Human acceptance: `FinishCriteriaPort` reports `acceptance: 'none'` in this production build (no acceptance record exists); `always` rows are therefore unsatisfiable by construction and would refuse `FINISH_CRITERIA_UNMET`. Only `code`'s `on-integration` mode is exercised, and its acceptance is the integration approval the eight checks already verify.
- `test-report` is **projected** from the recorded green gate run, not stored as a `test-report` artifact: this build has no separate test-report writer (R-74). The projection may read the task's newest ledger row when the finalize's operation id names none (a derived resume identity), which is stated in the provider doc (review F6). If the reviewer prefers a real writer, that is a follow-up card; the projection is asserted to never appear from a red run.
- Metadata-race boundary (review F1): the composed precheck reads the task once before the §9 claim. If an operator moves the backend's `mw.work_type` between that read and the claim, `launch`/`resume` refuse the run (no session, no code path) but the already-minted attempt cannot be settled from that surface (no settle seam); it is left to the existing §49/lease-expiry recovery, and the report says so rather than claiming a clean-up it does not perform.
- `EvidenceSummary` display class (review F4 correction): the tree's `contracts/src/board.ts` **does** extend it (`document`/`receipt`/`citation` and all four T09 kinds are mapped; the hunk is **T10's**, written in the shared tree). Plan 26 §B1's display clause is satisfied by that sibling hunk; this slice claims the additive `ARTIFACT_KINDS` only and no reinterpretation of existing kinds.
- Malformed reserved work-type metadata is a per-card `Task.workTypeProblem` marker (review F2 revision), never a throw from the row mapper and never a silent `code` default: `list()` stays readable, and every consumption point refuses it with `CAPABILITY_UNSUPPORTED`. The **structured** `details.reason = 'work-type-unreadable'` exists only where a `MyWorkErrorShape` is returned — the integrator's `admit`/`finalizeRow`; the launch surface's refusals (`precheck`/`launch`/`resume`) carry the typed code plus a human-readable `reason` message, because `AttemptLaunchPrecheck`/`AttemptLaunchRecord` have no `details` field (narrowed in §9 F2).
- `FINISH_CRITERIA_UNMET` writes nothing at all (no ledger refusal note), matching the slice's "refusal writes nothing"; other integrator refusals keep `noteRefusal`. Flagged for review (answered in §9 as kept-by-design).
- Shared tree, uncommitted: sibling T05-C/T10 edits are present in the working tree; builds/tests above ran under the cross-agent lock on the combined tree at the times recorded.

## 8. Open questions for the reviewer

1. `test-report` projection from a green gate run vs. a real `test-report` writer: is the projection the right reading of ADR028 for the code milestone, or should `requiredEvidence` mapping be revisited before acceptance?
2. `FinishCriteriaPort` lives in `contracts/src/worktype.ts` (a port beside the vocabulary) rather than in `execution` — chosen so the closed interface crosses the package boundary without an extra execution barrel export; is that placement acceptable?
3. `FinishCriteriaPort` is required in both `IntegratorDeps` and `IntegrationCompositionDeps` and asserted at construction (no fallback). Confirm that a composition that omits it failing at wiring (rather than refusing at `done`) is the intended failure mode. *(Review F5: behavioural cover now cited — see §9 F5.)*
4. Should the refusal record its diagnostics on the integration ledger row (like `noteRefusal` for gates) rather than writing nothing? *(Kept as "writes nothing" by design — see §9 F6/F7 dispositions.)*
5. Worker resume path cannot verify work type (no graph port) — accept as T09-remainder, or require persisting the work type on the attempt row? *(Partially closed by the §9 F1 second-line refusal in `launch`/`resume`; the pre-claim refusal is the primary gate.)*

---

## 9. Review fixes (independent review `PASS WITH FINDINGS`, `.tmp/review-t09/T09-review.md`)

All findings were addressed in the shared tree (no commit). Re-run totals: final rebuild exit 0; widest batch **270/270 pass, exit 0**; `work-finish.test.mjs` **27/27**.

| Finding | Disposition | Evidence |
|---|---|---|
| **F1 MAJOR** — the only non-code refusal was in `worker.runAttempt`, after the composed path had claimed the task, cut a worktree/branch and moved it to `assigned`; the report's "no attempt row…" claim was false at the composed level. | **FIXED.** `AttemptLaunch.precheck` now calls `workTypeClaimRefusal(task)` **before** the routing's §9 claim (app.ts already invokes precheck before `routingAdmit.admit`), so a non-runnable or unreadable type leaves no claim intent, no attempt row, no `attempt_worktree`, no `prepare` call, no session, no graph transition and no routed entry. `launch`/`resume` repeat the same refusal for the narrow metadata-race window (no settle seam exists on that surface, so an attempt minted inside the race is left for the existing §49/lease recovery — stated, not claimed clean). New **composed** regression mounts `createMyWorkApplication`, mounts taskgraph+model-catalog adapters and attempt fakes, ticks, and asserts all durable absences + the typed `CAPABILITY_UNSUPPORTED` refusal. RED-before-fix run: exit 1, 23/25 (both composed tests red, `0 !== 1`); pre-fix composed probe printed `assigned/rev2/1 intent/1 attempt/1 worktree/1 prepare/1 routed entry`, post-fix prints `ready/rev1/0/0/0/0/0` (exact JSON in §5). | `.tmp/tests-fixes-work-finish.log`, `.tmp/red-f1-composed.log`, `.tmp/tests-final-fixes2.log`, composed test names `composed admission refuses a non-code task before the claim…`, `composed admission refuses a malformed work-type marker…` |
| **F2 MINOR** — one malformed `mw.work_type` threw from `toTask`, so `list()` (board + scheduler plan) failed for the whole workspace. | **FIXED with an additive marker (chosen alternative).** The Beads projection no longer throws: malformed ⇒ `Task.workTypeProblem` (additive optional field, `contracts/src/task.ts`), card carries **no** `workType` (never a silent `code`). `list()` maps every row — a two-card test proves the sibling and the key-less card are unaffected. The refusal moved to the consumption points: the composed precheck and `launch`/`resume` answer `CAPABILITY_UNSUPPORTED` with a human-readable `reason` message (those surfaces have no `details` field — third-delta NIT 3 narrowed the wording); the integrator `admit`/`finalizeRow` answer the same code with structured `details.reason = 'work-type-unreadable'`. | `work-finish.test.mjs` `the Beads adapter projects…` (marker + `list()` blast radius), `a malformed work-type marker is refused at the integration admission…`, `composed admission refuses a malformed work-type marker…`; M3 mutation red |
| **F3 MINOR** — `FinishCriteriaPort` doc described a fallback the slice forbids. | **FIXED.** Doc now states the port is **required** in both deps and asserted at wiring; the fallback sentence is gone. | `packages/contracts/src/worktype.ts:304-321` |
| **F4 MINOR** — report §7 claimed the `EvidenceSummary` display class was not extended; the tree does extend it (T10's hunk). | **FIXED (report).** §7 now attributes the extension to T10 (`contracts/src/board.ts` adds `document`/`receipt`/`citation` and maps all four kinds) and says plan 26 §B1's display clause is satisfied by that sibling hunk; this slice claims only the additive `ARTIFACT_KINDS`. | §7 bullet above |
| **F5 MINOR** — production wiring proven only by a source regex. | **RESOLVED by existing behavioural coverage + retained pin.** `tests/stage4-gate.test.mjs` drives `createMyWorkApplication(...).integration.integrate` through the app's **own** composition to `integrated.state === 'done'` (and `integrator-finalize`/`integration-production` for the other levels); since `IntegratorDeps.finishCriteria` is required and `app.ts` is the only composition root, that `done` is only reachable with the evidence-backed provider supplied and the criteria evaluated. The source pin is kept as a fail-closed guard against deletion/rename (stated as a refactor-shaped red, not a silent pass). Re-ran `stage4-gate` green in the final batch. | `.tmp/tests-final-fixes2.log` (`stage4-gate`: `✔ one decision carries T-1 … into done`) |
| **F6 NIT** — projected `test-report` may come from a task-level fallback row while the stored kinds are attempt-scoped; doc read stronger than code. | **FIXED (doc precision).** Provider doc now states the fallback explicitly: looked up by the finalize's operation id first, by the task's newest ledger row only when that id names none (derived resume identities), with the finalize's own `record.gates` check remaining the authority. | `packages/controller/src/integration.ts` provider doc |
| **F7 NIT** — "912 lines" vs 977. | **FIXED (report).** §3/§B6 now say **1307 lines total / 1217 non-blank / 27 tests** (the review's 977/912 was measured before the composed regression was added; both numbers were correct for their tree). | this report |
| **F8 NIT** — `evaluateFinishCriteria('qa')` named the invalid string while using `code` criteria. | **FIXED.** A value outside the closed six is refused with typed `CONTRACT_MISMATCH` / `details.reason = 'work-type-malformed'`, `details.allowed = WORK_TYPES`; only `undefined` means `code`. | `packages/core/src/finish-criteria.ts`; `work-finish.test.mjs` `the evaluator refuses a malformed work type…` |

**Scope used for the fixes (all disclosed):** `packages/controller/src/attempt-launch.ts` (already Lead-granted; adds the precheck/second-line refusal), `packages/controller/src/scheduler-events.ts` anchor re-pin to `:131` (same Lead grant; T10's shared-file import shifted the literal), and the in-scope `contracts/src/task.ts`, `core/src/finish-criteria.ts`, `beads-adapter/src/adapter.ts`, `execution/src/integrator.ts`, `controller/src/integration.ts` (doc). Stale `agent.idle`/`agent.failed` anchors were avoided without touching `scheduler-events.ts` by keeping the two added type imports out of the file's import block (`GraphTask` alias over the already-imported `TaskGraphPort` / `ReturnType` of the core helper).

**Boundary unchanged:** full T09 remains open (non-Git integrators, publish/receipt runtime, `work-acceptance` HumanGate + migration); only `code` runnable; no plan doc, README, §1.1 or other evidence file edited; **no commit**.

### §9a Third delta — NITs (doc/accuracy only, this round)

- **NIT 1 (line counts)** — corrected: `packages/contracts/src/worktype.ts` is **328** lines, `packages/core/src/finish-criteria.ts` is **185**; `tests/work-finish.test.mjs` remains 1307 total / 1217 non-blank / 27 tests. (§3 above.)
- **NIT 2 (module doc)** — `packages/controller/src/attempt-launch.ts` rule 1 ("Ask before taking a lease") now names the work-type refusals: a declared-but-not-runnable type and a task carrying the unreadable `workTypeProblem` marker are refused by `precheck` **before** the §9 claim, so the refused decision mints no attempt and cuts no worktree. The edit is line-count-neutral (file stays 1472 lines), so the `agent.idle`/`agent.failed` inventory anchors stay `attempt-launch.ts:122/123` — verified by source line number.
- **NIT 3 (refusal-details precision)** — narrowed in §7 and §9 F2: structured `details.reason = 'work-type-unreadable'` is observable at the integrator's `admit`/`finalizeRow` only; the launch surface's refusals (`precheck`/`launch`/`resume`) carry the typed code plus a human-readable `reason` message because `AttemptLaunchPrecheck`/`AttemptLaunchRecord` declare no `details` field.
- **`resumeWaiting` explicitly does not re-check the work type** — the answered-wait observer reads the attempt, its wait, its worktree and its task, but it does **not** consult `task.workType`/`task.workTypeProblem` before adopting the session; it is the same T09-remainder class as the launch/resume metadata race (an attempt whose wait was registered before a backend metadata move is not re-gated by this observer). Stated, not claimed handled.
- **No behaviour changed by this round and no rebuild/re-run performed** (these are comments and report text; no doc test pins them). The last build/test evidence in §4/§5 is unchanged and still the final green state.

---

**Status: `READY_FOR_REVIEW` (review fixes applied — FIXES_APPLIED; third-delta NITs — NITS_DONE).** No commit; base `974009b`; working tree uncommitted (shared with sibling slices). The printed `line` numbers track this tree; the verifier should re-derive them after any sibling hunk.
