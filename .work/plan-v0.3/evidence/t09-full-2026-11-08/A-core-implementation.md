# T09 full — Slice A (contracts + pure core): implementation evidence

- **Card / slice:** shared task `task-1`; slice A of `.work/plan-v0.3/28-FULL-T09-2026-11-08.md` (§"Срез A", A1–A7).
- **Mode:** execute (author). This report is a claim to be reviewed; it issues no acceptance and no `PASS`.
- **Baseline:** branch `stage5/board-surface`, HEAD `67f1c23af40df2f33242f8a40488429f3a62b27b` (`67f1c23`). Tracked tree clean before the change.
- **Runtime:** pinned Node **v24.22.1** (not the system v26), `TEMP`/`TMP` under `C:\Users\Dmitry\AppData\Local\Temp`, `npm_execpath` pointing at the pnpm shim.
- **Review:** independent review `.work/plan-v0.3/evidence/t09-full-2026-11-08/A-review.md` → **PASS WITH FINDINGS**. The fixes for F1–F5/F7/F8 are in §7; F6 is an owner/plan item. A verification round returned **FIXES PARTIALLY VERIFIED** and raised six delta findings (N1–N6), applied in §8.
- **Verifier-recorded bundle hashes (pre-delta):** core `202A3C4C7429FBC7AB946556FCCA92579A9382A834FEE31599154913B7D7C058`, contracts `204D4698BE438B3BFE89C8FE6CAF5E58468B8171EC0F300530E475383673DEF1`.
- **Status:** `READY_FOR_REVIEW` (fixes applied).

## 1. Baseline / dependency gate

No T09 dependency blocks slice A: it is contracts + pure `core` only (plan 28 §"Срез A"). There is no earlier slice to gate on; slices B/C/D consume these shapes.

| # | Command | Exit | Observation |
|---|---|---|---|
| B0 | `node --version` | 0 | `v24.22.1` |
| B1 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` (before any edit) | 0 | 15 workspace projects built; log `.tmp/checks/29844/` |
| B2 | `git rev-parse HEAD`; `git status --porcelain` (before any edit) | 0 | `67f1c23`; no tracked modification, no in-scope untracked file |

## 2. What was done (A1–A7, final shape after F- and N-fixes)

All edits are inside the slice write scope: `packages/contracts/src/{worktype,security,claim,index,publish}.ts`, `packages/core/src/{finish-criteria,index,worktype-plan}.ts`, `tests/work-type-plan.test.mjs`. No app / execution / controller / smoke / pin / README / plan file was edited by me; no commit, no push. (Slices B/C/D edit their own files in the same shared tree; that tree is not my change.)

### A1 — execution plans, plan table, acceptance port (`packages/contracts/src/worktype.ts`)

- `:361` `WorkTypeExecution = 'isolated-session'` — the one execution plan this deployment runs; `:366` `WORK_TYPE_EXECUTIONS` closed/frozen; `isWorkTypeExecution`.
- `:384` `WorkTypePlan {workType, execution, integration, acceptance, requiredEvidence}`; `WORK_TYPE_PLAN_FIELDS` closed; `:426` frozen `WORK_TYPE_PLANS` for all six types, **derived from `FINISH_CRITERIA`** (only the `execution` axis is added).
- `:482` `resolveWorkTypePlan(workType|undefined)` — total; absent (and, defensively, an unreadable runtime value) resolves the `code` plan, the same documented back-compat rule as `resolveFinishCriteria`.
- `:496` `WorkAcceptanceState {decisionId?, state: FinishAcceptanceState}` + closed field list; `:518` `WorkAcceptancePort.request(taskId, attemptId, workType, meta)` / `read(taskId, attemptId, meta)` returning `Promise<Result<WorkAcceptanceState>>`. Documented as a **required** port and as a declaration only (no I/O in contracts).
- **F5, stated deployment deviation:** `:349` (on `WorkTypeExecution`) and `:415` (on `WORK_TYPE_PLANS`) carry an explicit paragraph: ADR028 `:403` says `non-git-ops` does not create a worktree, while this deployment still assigns it `isolated-session` because the run/review contracts are worktree/diff-bound and `worker-report` is written only by a run; real no-worktree execution is a named T09 remainder. Plan values unchanged.
- The accepted `FINISH_CRITERIA` / `resolveFinishCriteria` / `FinishCriteriaPort` / `FinishAcceptanceState` values are untouched (additions only); stale "only code runnable" docblocks were rewritten.

### A2 — publish/receipt vocabulary (`packages/contracts/src/publish.ts`, new, 972 lines)

- **The carrier rule (F1), module docblock `:12`:** `PublishEvidenceCommand.body` = the **UTF-8 JSON serialization of the kind's typed payload** (`PublishEvidencePayload`) = the stored artifact bytes. The publisher parses the body, validates it with `publishEvidencePayloadProblems`, hashes the exact bytes it stores and returns that hash as output identity (`PublishedEvidence.artifact` / `ArtifactPublication.hash`). `contentHash` is **not** an input field.
- `:75` closed `PublishEvidenceKind`; `:86` `PUBLISH_EVIDENCE_KINDS` exactly `['design-doc','manual-receipt','command-receipt','web-citation']`, frozen; `isPublishEvidenceKind`.
- `:111` closed `DeliverableKind = 'diff' | 'worker-report' | 'design-doc' | 'manual-receipt'`; `:122` `DELIVERABLE_KINDS` (exactly the non-`undefined` `deliverableKindFor` outputs); `isDeliverableKind`. `PublicationKind = PublishEvidenceKind | 'worker-report'`; `:149` `PUBLICATION_KINDS` = the five ledger kinds (the same frozen list C's `artifact_publish` CHECK mirrors); `isPublicationKind`.
- `:203` `PUBLISH_EVIDENCE_TRACE_FIELDS` = shared envelope `schema/taskId/attemptId?/operationId/actor/at`; content-bearing payloads `:218`–`:361` with closed `*_FIELDS` lists:
  - `design-doc` (`:218`): `title`, `body`;
  - `manual-receipt` (`:256`): `checklist` (attested items), `note?`;
  - `command-receipt` (`:294`): `command`, `result` (observed result);
  - `web-citation` (`:332`): `url`, `content` (quoted/fetched material).
  `:364` `PublishEvidencePayload` union; `:371` `PUBLISH_EVIDENCE_PAYLOAD_FIELDS`; actor reuses `DecisionActor` (`{kind:'owner', id}`, server-established — the command carries no actor).
- Output identity and carrier helpers: `PUBLISH_CONTENT_HASH_LENGTH=64`; `:391` `PUBLISH_CONTENT_HASH_PATTERN=/^[0-9a-f]{64}$/`; `isPublishContentHash` (documented as **output** identity, not an input field); `:427` `PUBLISH_EVIDENCE_BODY_MAX_BYTES = 256 KiB` — **N1**: raised to the board's evidence-body read bound with the layering documented in the constant's docblock (application command ≤ 256 KiB; board evidence-body read = the same 256 KiB / `BOARD_EVIDENCE_MAX_BYTES` T10; no HTTP publish route in this build — transport is T17; the API envelope's 64 KiB applies only to existing routes; the per-field UTF-16 caps compose inside the byte envelope); `:437` `isWithinPublishBodyBound`; `:521` `serializePublishEvidenceBody` — the **canonical** encoder (**N4**: object keys sorted recursively via `canonicalValue`, array order preserved; docblock states the publisher still hashes the exact bytes it is handed and the canonical form makes the hash reproducible from the typed payload).
- `:646` `publishEvidencePayloadProblems` — pure, total; closed fields, schema equality, actor shape, content-bearing fields, emptiness, list/command/result/document/URL bounds (`bad-url` included); `PUBLISH_PAYLOAD_PROBLEM_CODES` closed.
- `:757` `PublishEvidenceCommand {operationId, taskId, attemptId?, kind, contentType, body, expectedTaskRevision?}` + `:782` closed field list. `expectedTaskRevision` stays **optional** (Lead F1 decision): present ⇒ CAS against that task revision, absent ⇒ publisher reads the current revision in its transaction and records it.
- `:804` `PublishedEvidence {artifact: ArtifactRef, publication?: ArtifactPublication}` + `:812` closed field list — `artifact.ref` is the output identity (artifactId + SHA-256 of the exact stored bytes).
- `:832` `ArtifactPublication` (F3) `{publishId, operationId, taskId, attemptId?, kind: PublicationKind, artifactId, hash, version, taskRevision: Revision, actor: DecisionActor, createdAt}` + `:858` closed `PUBLICATION_FIELDS`. `attemptId` optional (operator/task-level), `taskRevision` is the CAS witness, `actor` is the server-established publisher.
- `:885` `DeliverablePublishRequest {operationId, taskId, attemptId, workspaceId, kind: DeliverableKind}` + `:912` closed field list. **N5:** the request docblock and the port doc now state **both memberships at both seams** — the contract closes the request kind to `DELIVERABLE_KINDS`; the publication recorder (this port's implementation, slice C) additionally requires `PUBLICATION_KINDS`, so `diff` (a deliverable kind for `code`) is a `CONTRACT_MISMATCH`; the publishable intersection is `worker-report`/`design-doc`/`manual-receipt`.
- `:933` `ArtifactPublishPort.publishDeliverable(request, meta)` / `publicationOf(operationId, meta)` — required cross-boundary port, operation replay identity, `meta.expectedRevision` as CAS witness, the two kind memberships documented as above.
- Exported additively from the contracts barrel: `packages/contracts/src/index.ts:111`.

### A3 — `work-acceptance` gate (`packages/contracts/src/security.ts`)

- `:188` `| 'work-acceptance'` appended to the `HumanGate` union; `:197` appended last to frozen `HUMAN_GATES`. The five accepted gates keep their values and positions; `DOMAIN_IMPLIED_GATES` unchanged. The frozen DB CHECK is widened by slice C's own migration, not edited here.

### A4 — durable plan on the claim (`packages/contracts/src/claim.ts`, type-only)

- Additive optional `ClaimCommand.workType?: WorkType` (doc block `:222`, field `:232`) and `AttemptRecord.workType?: WorkType` (doc `:292`, field `:302`). Both document "absent ⇒ `code`", the same back-compat rule `WorkerAdmission.workType` uses. No runtime code reads/writes these fields in this slice; the build/typecheck is their test and the durable column is slice B.

### A5 — pure plan resolvers (`packages/core/src/worktype-plan.ts`, new, 342 lines; `finish-criteria.ts` reduced to the evaluator)

- `:60` `RUNNABLE_WORK_TYPE_EXECUTIONS = ['isolated-session']`; `:70` `RUNNABLE_WORK_TYPES` = all six (frozen); `:76` `isRunnableWorkTypeExecution`; `:92` `isRunnableWorkType(undefined|null|'') === true`, malformed `false`.
- `:119` `workTypePlanRefusal(workType|''|null|undefined)` (F2 + N3): absent — `undefined`, `NULL`, **or the empty string** (the Beads projection's three "no work type" spellings, `workTypeOf` in `packages/beads-adapter/src/adapter.ts:1346–1356`) — ⇒ `code` runnable; a readable plan whose execution this deployment does not declare ⇒ typed `CAPABILITY_UNSUPPORTED` with `details {workType, execution, reason:'work-type-not-runnable'}` (none of the six is refused); a non-empty malformed string ⇒ typed `CAPABILITY_UNSUPPORTED`, `details.reason:'work-type-unreadable'`, message containing "unreadable work type".
- `:176` `workTypePlanMismatch(durable: WorkType|''|null|undefined, durableProblem, observed: …same…, observedProblem)` (F4 + N3): `details.reason` is `'work-type-plan-mismatch'` for two readable, different plans, and `'work-type-unreadable'` when a side carries a problem marker or a **non-empty string** outside the closed six. Absent means `code` on either side; `NULL` and `''` count as absent (same as `resolveWorkTypePlan`); a non-string defensive value is also absent. Result frozen.
- `:261` `acceptanceFromDecision(state|undefined)` — `answered→answered`, `pending→pending`, `expired→expired`, `cancelled→none`, absent/invalid→`none` (total).
- `:289` `deliverableKindFor(workType|''|null|undefined)` — `code→diff`, `research/analysis→worker-report`, `document→design-doc`, `manual→manual-receipt`, `non-git-ops→undefined`, absent/NULL/''⇒`diff`; return type narrowed to `DeliverableKind | undefined` (the contract's closed deliverable set).
- `:322` `runnableWorkTypeRefusal` — **deprecated transitional bridge** (see §6 D2; reviewer F6 is an owner decision and was not in my fix list). It applies the same absence rule (`undefined`/`null`/`''` ⇒ `code`), so the bridge and the plan vocabulary cannot disagree about what absence is (N3).
- `packages/core/src/finish-criteria.ts` now exports only `missingFinishEvidence` (`:53`), `missingFinishAcceptance` (`:69`), `evaluateFinishCriteria` (`:90`); its stale docblock was rewritten. Evaluator behaviour unchanged.

### A6 — barrels (additive)

- `packages/contracts/src/index.ts:111` `export * from './publish.ts'`.
- `packages/core/src/index.ts` — finish-criteria block reduced to its three evaluator exports (`:551`); new block exports `RUNNABLE_WORK_TYPE_EXECUTIONS`, `RUNNABLE_WORK_TYPES`, `acceptanceFromDecision`, `deliverableKindFor`, `isRunnableWorkType`, `isRunnableWorkTypeExecution`, `runnableWorkTypeRefusal`, `workTypePlanMismatch`, `workTypePlanRefusal` from `./worktype-plan.ts` (`:564`). Every previously exported core name is still exported, so no consumer import changes.

### A7 — tests (`tests/work-type-plan.test.mjs`, new, **24 tests, 979 lines**)

Header documents scope and the carrier rule. Coverage:

1. `WORK_TYPE_EXECUTIONS` closure/order/frozen + total `isWorkTypeExecution` (negative values).
2. `WORK_TYPE_PLANS` = literal plan table (all six rows, frozen row/evidence list, closed field order, derived-from-`FINISH_CRITERIA` invariants, execution ∈ runnable executions).
3. `resolveWorkTypePlan` totality: six rows by identity, absent ⇒ code plan, unreadable values ⇒ code plan without throwing.
4. Accepted finish-criteria contract intact beside the plans.
5. `WorkAcceptanceState` (F7): closed field list, built `{decisionId, state}` record, optional `decisionId`, negative states.
6. `PUBLISH_EVIDENCE_KINDS` closed exactly four; every kind an existing `ArtifactKind`; `ARTIFACT_KINDS` unchanged.
7. `DELIVERABLE_KINDS` and `PUBLICATION_KINDS` closed, related to publish kinds and `core.deliverableKindFor`; negative values refused. **N5:** a separate test pins the two memberships and their intersection (`worker-report`/`design-doc`/`manual-receipt`), and that `diff` is a deliverable kind the publication recorder refuses.
8. Four schema ids versioned/distinct/reachable; per-kind payload field lists closed, frozen and content-bearing (no `contentHash` input).
9. Output identity hash rule + body bound/helper (empty/oversized/non-bytes refused); bound pinned at `256 * 1024` (N1).
10. Payload bounds are exported positive integers and pinned values (N1 included).
11. **N1 composition test:** every kind at its per-field character caps, encoded as worst-case multibyte UTF-8 (`'漢'`, 3 bytes/code unit), is schema-valid and fits the byte bound; the design-doc worst case shows the margin explicitly; the JSON-escaping worst case (control characters, up to 6 bytes/unit) also fits; exactly-at-bound passes and one-byte-over is refused.
12. `publishEvidencePayloadProblems`: valid payloads accepted; not-an-object; content fields required; `contentHash` unknown-field; foreign-kind fields; schema mismatch; bad actor; wrong types/empties; list/command/result/document/URL bounds; optional `note`/`attemptId`; `result: ''` accepted; closed verdict shape.
13. Command / `PublishedEvidence` / `ArtifactPublication` / `DeliverablePublishRequest` closed field lists (pinned literals, frozen); full + task-level publication records; the command carries serialized payload and optional CAS witness; output carrier is the artifact ref. **N2:** the former self-referential fixture check was replaced with literal expected values for `PUBLISHED_EVIDENCE_FIELDS` and `ARTIFACT_REF_FIELDS`.
14. `HUMAN_GATES` append-only.
15. All six runnable; malformed not runnable; **N3:** `''` is runnable (`code`).
16. No readable plan refused; **N3:** `''` is not refused; malformed non-empty strings are typed unreadable refusals.
17. `workTypePlanMismatch`: absent (`undefined`/`null`/`''`) pairs accepted; non-empty-string-outside-six unreadable wins; specific mismatch pairs; null/`''`↔present both directions; frozen results/messages.
18. `acceptanceFromDecision` all states + absent/null/invalid → `none`.
19. `deliverableKindFor` all six; codomain is `DELIVERABLE_KINDS`; absent/NULL/'' ⇒ `diff`.
20. Frozen/append-only invariants for every table added; enforced-frozen mutations (`TypeError`) leave state intact.
21. Evaluator regression: `code` completes; `research` still refused while acceptance is `pending`, accepted at `answered`.
22. **N4 canonical test:** two key orders of one payload (including the actor's keys) serialize to identical bytes; array order (checklist) is preserved and therefore changes the bytes.

## 3. Commands and exit codes

Preamble for every command:

```powershell
$env:PATH = 'C:/Users/Dmitry/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;' + $env:PATH
$env:TEMP = 'C:\Users\Dmitry\AppData\Local\Temp'; $env:TMP = $env:TEMP
$env:npm_execpath = 'C:/Users/Dmitry/AppData/Roaming/npm/node_modules/pnpm/bin/pnpm.mjs'
cd H:\Repo\DSH-MyWork
```

### 3.1 Fix round F1–F8 (kept for the audit trail; verified by the verifier)

| # | Command | Exit | Observation |
|---|---|---|---|
| 1 | `tsc --noEmit -p tsconfig.json` in `packages/contracts` / `packages/core` | **0** / **0** | post-F1–F5 typecheck |
| 2 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` (fix round; `.tmp/t09-a-fix-build.log`, final `.tmp/t09-a-fix-build2.log`) | **0** | 15 projects built |
| 3 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs typecheck` (`.tmp/t09-a-fix-typecheck.log`) | **0** | all 15 packages |
| 4 | `node scripts/run-tests.mjs tests/work-type-plan.test.mjs` (`.tmp/t09-a-fix-focused-final.log`) | **0** | 21/21 |
| 5 | `… tests/work-type-plan.test.mjs tests/boundaries.test.mjs` (`.tmp/t09-a-fix-focused-b2.log`) | **0** | 53/53 |
| 6 | `… tests/work-finish.test.mjs` / `… tests/human-decision.test.mjs` (current tree) | **0** / **0** | 28/28 and 18/18 — sibling slices' rewrites |
| 7 | Mutations M1/M2/M3 (runnable set, publish-kind closure, carrier serializer) | red runs | restored with before==after SHA; final green 21/21 |

### 3.2 N-fix delta round (this revision; under the shared gate lock)

The delta round ran under `.tmp/gate-lock.mjs` (`acquire --owner impl-core-n --timeout 1800`; release exit 0) so no sibling test run could overlap the rebuild. The helper recorded breaking a stale 900 s lock held by `impl-integration` before acquiring; the build lock serialized the actual `pnpm -r build` with any sibling build. Logs: `.tmp/t09-a-n-*.log`.

| # | Command | Exit | Observation |
|---|---|---|---|
| 1 | `tsc --noEmit -p tsconfig.json` in `packages/contracts` | **0** | post-N1/N4/N5 sources |
| 2 | `tsc --noEmit -p tsconfig.json` in `packages/core` | **0** | post-N3 sources |
| 3 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` (log `.tmp/t09-a-n-build.log`) | **0** | 15 projects built |
| 4 | `node scripts/run-tests.mjs tests/work-type-plan.test.mjs` (log `.tmp/t09-a-n-focused.log`) | **0** | **24/24 pass** |
| 5 | `node scripts/run-tests.mjs tests/work-type-plan.test.mjs tests/boundaries.test.mjs` (log `.tmp/t09-a-n-focused-boundaries.log`) | **0** | **56/56 pass** |
| 6 | Mutation M4 on final built contracts: `PUBLISH_EVIDENCE_BODY_MAX_BYTES` back to 64 KiB + focused run | red run | 24 tests / 21 pass / 3 fail — exactly the bound/composition tests ("an artifact/publication hash…", "the payload bounds…", "the byte bound composes…"); the captured shell exit code was masked by the output filter, the failure list is the evidence |
| 7 | Mutation M5: built `serializePublishEvidenceBody` loses `canonicalValue` + focused run | **1** | 23/24 pass, 1 fail ("the serializer is canonical…") |
| 8 | Restores of M4/M5 | **verified** | contracts lib SHA before == after; final focused run **24/24 pass, exit 0** on the restored build |
| 9 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs typecheck` (retry; log `.tmp/t09-a-n-typecheck2.log`) | **0** | all 15 packages typecheck |
| 10 | First full-workspace typecheck attempt in this round (log `.tmp/t09-a-n-typecheck.log`) | 1 | transient sibling state, not a slice-A error: `src/integrator.ts(56,8): error TS6133: 'ArtifactPublication' is declared but its value is never read` in **packages/execution** (slice D mid-edit, out of scope). The retry after the sibling settled is row 9; `packages/contracts` and `packages/core` typechecked green throughout (rows 1–2). |

Final built bundles of the delta build: core `DDC80F486DA92A6961A3F1490B71FFB8132DC6249AFF49EDD4986E28FBBFCD09`, contracts `AAE93EF48345B2C5DE1FF13307E85204F90D38EDDC94CB3FBE802D4E0FAB63D6`.

### 3.3 Original implementation round (kept for the audit trail)

Baseline build exit 0; RED focused run exit 1 before implementation; original change build exit 0; original focused 19/19 exit 0; focused+boundaries 51/51; near-neighbour contract suites 69/69; typecheck 0. The then-red cross-slice pins (`work-finish`, `human-decision`) were resolved by their owning slices later (see §4.3).

The full workspace `check` was **not** run by me (it belongs to the Lead's final gate). No `git commit`, `git push`, `git add`, stash, checkout, or write outside the slice write scope was performed.

## 4. Evidence excerpts

### 4.1 Focused suite (delta round, final)

```
ℹ tests 24
ℹ pass 24
ℹ fail 0
FINAL_FOCUSED_EXIT=0
```

`.tmp/t09-a-n-focused.log` / `.tmp/t09-a-n-focused-boundaries.log` carry the per-test names.

### 4.2 Delta mutations (the tests can fail; restored byte-for-byte)

```
M4  contracts/lib: PUBLISH_EVIDENCE_BODY_MAX_BYTES 256*1024 -> 64*1024
    ✖ an artifact/publication hash is output identity, and the body bound is exported
    ✖ the payload bounds are exported positive integers
    ✖ the byte bound composes with the per-field character caps (worst-case multibyte fits)
    ℹ tests 24 / pass 21 / fail 3
    contracts lib SHA restored: true

M5  contracts/lib: serializer loses canonical key ordering
    ✖ the serializer is canonical: key order does not change the bytes
    ℹ tests 24 / pass 23 / fail 1     M5_EXIT=1
    contracts lib SHA restored: true

Final focused run on the restored build: ℹ tests 24 / pass 24 / fail 0     exit 0
```

The earlier F-round mutations (M1 runnable set, M2 publish-kind closure, M3 carrier serializer) were performed on the verified pre-delta build (`core 202A3C4C…C058`, `contracts 204D4698…DEF1`) with the same restore discipline.

### 4.3 Cross-slice pins from the original round — now green

The original round left three expected pin failures (work-finish `:307`; human-decision `:103`/`:340`) because the shared test files were outside my write scope and the sibling slices had not landed. In the current tree those files were updated by their owners — `tests/work-finish.test.mjs` 28/28 green after slice B's plan-aware rewrite, `tests/human-decision.test.mjs` 18/18 green after slice C's `HUMAN_GATE_ACCEPTANCE_CHECK` migration. I did not edit either file.

### 4.4 Consumer adoption of the carrier rule and publication shape (outside my scope; observed)

Slice C's runtime consumes the fixed contract (read-only observation, not my edit): `packages/controller/src/publish.ts` imports `PUBLICATION_KINDS`, `PUBLISH_EVIDENCE_BODY_MAX_BYTES`, `publishEvidencePayloadProblems`; it decodes the body as fatal UTF-8 (`:497`), `JSON.parse`s it (`:506`), validates via `publishEvidencePayloadProblems` (`:519`), enforces the byte bound (`:797`), and maps `taskRevision`/`actor: DecisionActor` into the publication. **Correction (N6):** it does **not** import `serializePublishEvidenceBody` — the canonical encoder is the producer/test-side helper this contract ships; C's module doc only *mentions* the encoder (line 11) as the producer's helper. `packages/controller/src/artifact-publish-schema.ts` re-exports the contract's `PUBLICATION_KINDS` as the ledger kind list. This is corroboration that F1/F3/F8/N5 shapes are consumable; their slice review owns those files.

## 5. Boundaries / limitations stated honestly

- **This slice is contracts + pure functions only.** It does not implement the `attempt.work_type` column/saga write (B), launch/worker/`resumeWaiting` revalidation (B), the `human_decision` CHECK migration and `WorkAcceptancePort` producer (C), the `artifact_publish` ledger/publish runtime (C), integrator dispatch/publication/acceptance (D), or the six E2E suites (E). Consumers use `workTypePlanRefusal`, `workTypePlanMismatch`, `acceptanceFromDecision`, `deliverableKindFor`, `PublishEvidenceCommand`/`PublishedEvidence`, `DeliverablePublishRequest`, `ArtifactPublication` and the two ports.
- **Carrier rule and bounds layering (N1).** `publishEvidencePayloadProblems` enforces the payload fields and character caps; the **byte** bound is enforced by the publisher (slice C) and is exported/documented, backed by `isWithinPublishBodyBound`. It is deliberately the same 256 KiB as the board's evidence-body read (T10) so published evidence is always readable; the API envelope's 64 KiB applies only to the HTTP routes that exist (none publishes evidence; transport is T17). The suite proves a worst-case multibyte schema-valid payload fits and a byte-over-bound body is refused.
- **`workTypePlanRefusal` refuses malformed non-empty values** and refuses none of the six readable plans; absent/NULL/`''` mean `code` (N3). The not-runnable branch is not exercised by current data (no declared plan is refused) but is a real comparison against `RUNNABLE_WORK_TYPE_EXECUTIONS`; the unreadable branch is exercised by tests.
- **A4 is type-only**; its evidence is the exit-0 build/typecheck, not a behavioural test.
- **The canonical serializer (N4)** makes bytes/hash reproducible from the typed payload; the publisher still hashes the exact bytes handed to it, so a hand-assembled non-canonical body is a different (but valid) artifact hash — documented, not silently normalized by the publisher.
- **Mutation coverage is five breakages** (runnable set, publish-kind closure, carrier serializer, byte-bound composition, canonical ordering), not exhaustive; the remaining assertions were reviewed by construction.
- **F6 is an owner decision, not applied by me.** The reviewer is right that plan §A7 assigns the `work-finish` pin rewrite to slice A while A's write scope omits the file; Lead's fix list did not include F6, and slice B has since rewritten it in its own scope (28/28 green).
- **Shared-tree concurrency is real.** Slices B/C/D write the same tree. One full-workspace typecheck attempt in this round tripped on slice D's in-flight `integrator.ts` unused import (not my file); the retry was green. All quoted test results were taken under the shared gate lock with every `lib/index.js` present.
- **No live profile / task board / plan doc / README was touched.** Temporary logs are under gitignored `.tmp/`; the only new `.work/` path is this evidence directory.
- **Not run:** full `node … check` (Lead's gate), smoke, migration pins, app-store/model-request/instance-migration pins — not slice A's targeted set.

## 6. Deviations and decisions the reviewer should target

**D1 — `DeliverablePublishRequest` does not repeat `OperationMeta` as a field** (reviewer agreed: sound). `meta` (with `meta.expectedRevision` as CAS witness) travels as the port's second argument; the request is `{operationId, taskId, attemptId, workspaceId, kind: DeliverableKind}`. Documented at `publish.ts:885–:914`.

**D2 — transitional bridge instead of an immediate behaviour flip.** `runnableWorkTypeRefusal` moved to `packages/core/src/worktype-plan.ts:322` (`@deprecated`, pre-plan behaviour, same absence rule as the plan helpers). Slice B has migrated the launch/worker call sites; the integrator migration is slice D's. Reviewer F6 (the plan/scope contradiction for `tests/work-finish.test.mjs`) is an owner item: slice B's rewrite resolved the red in practice.

**D3 — no separate `PublishEvidenceRecord` type.** `PublishedEvidence` is the stored/replayed result (artifact ref + optional publication) and the carrier rule makes the payload recoverable from the stored bytes; slice C can add a record type additively if its read model needs one.

**D4 — `resolveWorkTypePlan` is total over malformed input (⇒ `code` plan).** The resolver is total; the **guard** is where malformed is refused (F2). Both halves are pinned.

**D5 — pure helpers in contracts.** The validator, canonical serializer, body-bound helper and hash-shape helper make the rules executable data; slice C calls the validator and enforces the body bound.

**D6 — in-scope prose updated; F5 deviation recorded.** `contracts/worktype.ts` module/`HumanAcceptance`/`FinishAcceptanceState` docblocks and `core/finish-criteria.ts` were updated; `WORK_TYPE_EXECUTIONS`/`WORK_TYPE_PLANS` carry the ADR028 `:403` deviation paragraph. Out-of-scope stale prose in `worker.ts`/`integrator.ts` remains for slices B/D.

## 7. Review fixes (A-review findings, F-round)

| Finding | Disposition | Evidence |
|---|---|---|
| **F1 MAJOR** — publish payload had no usable carrier | **FIXED.** One documented rule: `command.body` = UTF-8 JSON of the typed payload = stored artifact bytes; content fields per kind; `contentHash` removed from inputs; output identity via `PublishedEvidence.artifact`/`ArtifactPublication.hash`; `serializePublishEvidenceBody`; body bound exported/documented/helper; `expectedTaskRevision` optional with precise CAS semantics | `publish.ts:12` (rule), `:218`–`:378` (content payloads/fields), `:382`–`:443` (identity/bound), `:445`–`:523` (canonical encoder), `:757`–`:812` (command/output); tests 8–13; mutations M3/M5; slice C consumer evidence §4.4 |
| **F2 MINOR** — `workTypePlanRefusal` answered "runnable" for malformed | **FIXED.** Non-empty malformed values → typed `CAPABILITY_UNSUPPORTED`, `details.reason='work-type-unreadable'`; absent/NULL (and now `''`, N3) ⇒ code runnable | `worktype-plan.ts:119–:174`; test 16 |
| **F3 MINOR** — `ArtifactPublication` could not represent the ledger row | **FIXED.** `attemptId?`, `actor: DecisionActor`, `taskRevision: Revision`, `kind: PublicationKind`, closed `PUBLICATION_FIELDS` | `publish.ts:814–:881`; test 13 |
| **F4 MINOR** — `workTypePlanMismatch` treated SQLite `NULL` as unreadable | **FIXED.** `null` (and now `''`, N3) are absent ⇒ code; only a non-empty string outside the six is unreadable; non-string defensive values absent | `worktype-plan.ts:176–:252`; test 17 |
| **F5 MINOR** — `non-git-ops` on `isolated-session` contradicts ADR028 `:403` | **FIXED AS DOCUMENTATION** (values unchanged): stated-deviation paragraphs on `WorkTypeExecution` and `WORK_TYPE_PLANS` | `worktype.ts:349–:360`, `:415–:425` |
| **F6 MINOR** — red `work-finish` pin is slice A's; plan/scope contradiction | **OWNER ITEM (not applied by me).** Not in Lead's fix list; file outside my scope; slice B rewrote it (28/28 green) | §4.3; §6 D2 |
| **F7 MINOR** — vacuous acceptance-state test; frozen list unchecked | **FIXED.** Built record/keys/optional decision id/negative states; `WORK_ACCEPTANCE_STATE_FIELDS` in frozen-table test; N2 then removed the last tautological assertion elsewhere | tests 5 and 20; §8 N2 |
| **F8 NIT** — command/port envelope not closed | **CLOSED AS FAR AS A CAN.** Closed `DELIVERABLE_KINDS`/`PUBLICATION_KINDS`; exported/documented body bound + helper; optional CAS documented; `publishDeliverable` doc requires the closed kind (both memberships, N5). No `publishEvidenceCommandProblems`: command validation is slice C's transaction; C implements it (observed §4.4) | `publish.ts:111–:167`, `:405–:443`, `:885–:972`; tests 7, 9, 13 |

**Corrections to the previous report (N6 + reviewer's list):** the test file is **24 tests / 979 lines** (earlier "19 tests, 607 lines" was wrong); `claim.ts` additions start at `:221`/`:291` with fields `:232`/`:302`; the two `human-decision` pins are **not** assigned to slice C by plan §C4 (only `:340` is named) — the red was caused by A3 and was resolved by C's migration, not my edit; "the validator enforces every bound" was corrected to "payload bounds, while the body bound is publisher-enforced" — and N1 raised that byte bound to the board-read 256 KiB; "`WORK_TYPE_PLANS` is a literal transcription of ADR028" was corrected to "the four criteria columns are ADR028's; the `execution` axis is this deployment's plan with the stated `non-git-ops` deviation"; the mutation procedure was re-performed on the final builds with before/after hashes (F-round and N-round); and the C-import claim was corrected in §4.4 (C does **not** import `serializePublishEvidenceBody`; it decodes/parses the body itself).

## 8. N-fixes (delta round)

| Finding | Disposition | Evidence |
|---|---|---|
| **N1 MINOR** — per-field char caps and the 64 KiB byte bound do not compose (32k-CJK design-doc ≈ 96 KB > 64 KiB) | **FIXED.** `PUBLISH_EVIDENCE_BODY_MAX_BYTES` raised to the board-read bound **256 KiB**, with the layering documented on the constant (application command ≤ 256 KiB; board evidence-body read = same 256 KiB, T10; no HTTP publish route — T17; per-field UTF-16 caps compose inside the byte envelope). Per-field caps unchanged. Composition pinned by a test: every kind at its caps in worst-case multibyte UTF-8 is schema-valid and within the bound; the JSON-escaping worst case also fits; exactly-at-bound accepted, one byte over refused | `publish.ts:405–:443`; tests 9–11; M4 mutation (bound back to 64 KiB) → 3 bound/composition tests red |
| **N2 NIT** — tautology at `tests/work-type-plan.test.mjs:397-399` | **FIXED.** The self-referential fixture-key check was replaced with literal expected values: `PUBLISHED_EVIDENCE_FIELDS === ['artifact','publication']` and `ARTIFACT_REF_FIELDS === ['artifactId','hash']` (both can fail if the contract drifts) | test 13; file now 979 lines / 24 tests |
| **N3 NIT** — `''` unreadable to `workTypePlanRefusal` but absent to `workTypePlanMismatch` | **FIXED AND ALIGNED with the Beads projection rule** (`workTypeOf`: absent/`null`/`''` = "no work type"): `isRunnableWorkType`, `workTypePlanRefusal`, `workTypePlanMismatch` and the deprecated bridge all treat `undefined`/`NULL`/`''` as absent ⇒ `code`; only a **non-empty** string outside the six is unreadable. Signatures widened to `WorkType \| '' \| null \| undefined` so the rule is typed, not cast. Pinned by tests | `worktype-plan.ts:92–:120`, `:176–:252`, `:322–:334`; `packages/beads-adapter/src/adapter.ts:1346–:1356`; tests 15–17 |
| **N4 NIT** — "canonical" serializer was key-order dependent | **FIXED.** `canonicalValue` sorts object keys recursively (array order preserved: a checklist's order is content), so two equivalent payloads serialize to identical bytes; docblock states the serializer is the canonical encoder while the publisher still hashes the exact bytes it is handed. Pinned by a determinism test (two key orders, including the actor's keys → identical bytes; reversed checklist → different bytes) | `publish.ts:445–:523`; test 22; M5 mutation red |
| **N5 NIT** — port doc said only `DELIVERABLE_KINDS`; C additionally requires `PUBLICATION_KINDS` (`diff` refused) | **FIXED IN CONTRACT DOC + TEST.** The request and port docblocks now state both memberships and which seam checks which: the typed request closes the kind to `DELIVERABLE_KINDS`; the publication recorder (slice C's implementation) additionally requires `PUBLICATION_KINDS`, so `diff` is a `CONTRACT_MISMATCH`; the publishable intersection is `worker-report`/`design-doc`/`manual-receipt`. A test pins the intersection and that `diff` is deliverable-but-not-publishable | `publish.ts:885–:972`; test in §A7 item 7 |
| **N6 NIT** — report claimed C imports `serializePublishEvidenceBody` (it does not) and quoted a wrong F1 anchor; counts/anchors stale | **FIXED.** §4.4 corrected: C decodes the body as fatal UTF-8, `JSON.parse`s it, validates with `publishEvidencePayloadProblems`, enforces the byte bound, and never imports the encoder (it only mentions it as the producer's helper). All A2 anchors updated to the post-N file; F1 row anchors corrected (content fields `:218`–`:378`); file/test counts corrected (publish.ts 972 lines; test 979 lines / 24 tests). Verifier-recorded pre-delta bundle hashes are quoted in the header, post-delta hashes in §3.2 | report §2, §3.2, §4.4, §7 |

## 9. Reviewer targets (what is most likely to be wrong)

1. The **bounds composition (N1)**: 256 KiB is taken as both the command bound and the board read bound; check that is the intended layering (as opposed to tightening the per-field caps instead).
2. The **canonical encoder (N4)**: sorting object keys recursively is a smallest-change choice; confirm no payload's semantics depend on object key order (arrays are intentionally order-bearing and never sorted).
3. The **absence rule (N3)**: `''`/`NULL`/`undefined` ⇒ `code` is the Beads projection's rule; confirm no admission path wants `''` to be refused as unreadable.
4. The **`PUBLICATION_KINDS` membership (N5)**: the contract documents it; the runtime check lives in slice C's publisher (out of my scope) — pre-delta C already refused `diff`, so the two seams agree.
5. The **carrier/payload field sets (F1)** and **`ArtifactPublication` actor typing** (`DecisionActor`, owner-only; attempt provenance travels in `attemptId`) — slice C consumes both.

---

**Status: READY_FOR_REVIEW (fixes applied)** — delta round under the shared gate lock: full build exit 0, full workspace typecheck exit 0 (retry; the first attempt tripped on a sibling slice's transient unused import), focused suite **24/24 exit 0**, focused+boundaries **56/56 exit 0**, N-mutations (bound composition, canonical serializer) red-then-restored with matching SHA-256 and a final green run; sibling suites affected by the contract are green in the current tree (work-finish 28/28, human-decision 18/18). No acceptance is issued here.
