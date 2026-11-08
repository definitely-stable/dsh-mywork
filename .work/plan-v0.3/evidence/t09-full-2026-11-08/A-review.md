# Вердикт: PASS WITH FINDINGS — slice A (contracts + pure core at baseline `67f1c23`) states the accepted contract correctly, derives the plan table from it and is green, but the publish payload has no usable carrier for the producer slice C must build (one MAJOR contract gap), plus six minor deviations/process items and one NIT.

## Проверенные команды

| # | Команда | Exit | Наблюдение |
|---|---|---|---|
| 1 | `git rev-parse --abbrev-ref HEAD; git rev-parse HEAD; git status --porcelain` | 0 | branch `stage5/board-surface`, HEAD `67f1c23`; at 00:34 only the six slice-A files modified + `publish.ts`/`worktype-plan.ts`/`tests/work-type-plan.test.mjs` untracked; at 00:46 B/C files additionally modified/new (other agents) |
| 2 | `git diff --stat -- packages/contracts/src/... packages/core/src/...` | 0 | 6 files changed, +263/−71; `worktype.ts` +218, `finish-criteria.ts` −62; `claim.ts` +25, `security.ts` +10, barrels +19 |
| 3 | `git diff -- packages/contracts/src/worktype.ts` (and security/claim/barrels/finish-criteria) | 0 | additions only in the accepted surfaces; the only removals are the old `runnableWorkTypeRefusal`/`RUNNABLE_WORK_TYPES` block in `core/finish-criteria.ts` and stale docblocks |
| 4 | `node scripts/run-tests.mjs tests/work-type-plan.test.mjs` | 0 | `tests 19 / pass 19 / fail 0` (report §4.1 reproduced) |
| 5 | `node scripts/run-tests.mjs tests/work-type-plan.test.mjs tests/boundaries.test.mjs` | 0 | `tests 51 / pass 51 / fail 0` (report §3 row 7 reproduced) |
| 6 | `node scripts/run-tests.mjs tests/security.test.mjs tests/events.test.mjs tests/gates-contract.test.mjs tests/evidence.test.mjs` | 0 | `tests 69 / pass 69 / fail 0` (report §3 row 8 reproduced) |
| 7 | `node scripts/run-tests.mjs tests/work-finish.test.mjs` | 1 | `tests 27 / pass 26 / fail 1`; failing test at `tests/work-finish.test.mjs:306`, first assertion `:307` — exactly the report's expected pin |
| 8 | `node scripts/run-tests.mjs tests/human-decision.test.mjs` | 1 | `tests 18 / pass 16 / fail 2`; failing tests at `:94` (assertion `:103`) and `:337` (assertion `:340`) — exactly the report's expected pins |
| 9 | `Get-FileHash packages/core/lib/index.js; packages/contracts/lib/index.js` | 0 | `43812E51…196B` / `40BE8951…D55C` — **equal to the report's quoted M1/M2 restoration hashes**; the final build is the one the report describes |
| 10 | inline ESM probe against `packages/{core,contracts}/lib/index.js` | 0 | `workTypePlanRefusal('qa') === undefined`; `isRunnableWorkType('qa') === false`; `runnableWorkTypeRefusal('qa')` = `CAPABILITY_UNSUPPORTED`; `resolveWorkTypePlan('qa').workType === 'code'`; `workTypePlanMismatch(null,…).details.reason === 'work-type-unreadable'`; `acceptanceFromDecision('cancelled') === 'none'`; `deliverableKindFor(null) === 'diff'` |
| 11 | `Get-Content .tmp/t09-a-typecheck.log`; `Select-String .tmp/t09-a-build.log -Pattern error` | 0 | typecheck log: 15 workspace projects each `tsc --noEmit -p tsconfig.json`; build log: 15-of-16 scope, no error line (log does not print an exit code) |
| 12 | `git log -1 --oneline; git diff --cached --stat; git reflog -2` | 0 | HEAD still `67f1c23`, nothing staged, no new commit; baseline unchanged |
| 13 | `Get-ChildItem` mtimes of A files vs B/C files; `Get-ChildItem packages/*/lib/index.js` | 0 | A sources 00:17–00:25; B/C sources 00:39–00:45; `core/lib` 00:26, `execution/lib` 00:29, `controller/lib` 00:29, `contracts/lib` rebuilt 00:45 with identical hash |
| 14 | `Select-String packages/**/src/*.ts,tests/*.mjs -Pattern 'PUBLISH_EVIDENCE_BODY_MAX_BYTES',…` | 0 | the 64 KiB body bound has a definition and a test pin only — no validating consumer anywhere |

The focused suites were run with the pinned Node `v24.22.1`, `TEMP`/`TMP` under `C:\Users\Dmitry\AppData\Local\Temp`, without
building or editing any repository file. No test writes were observed in the tree (`git status` unchanged for slice-A paths).

**Scope and shared tree.** Read-only review of the uncommitted slice A of plan 28 §"Срез A"
(`packages/contracts/src/{worktype,security,claim,index,publish}.ts`,
`packages/core/src/{finish-criteria,index,worktype-plan}.ts`, `tests/work-type-plan.test.mjs`); the implementer report was treated
as a claim set and tested against source, built `lib/`, and the focused suites. At the first `git status` (00:34) the tree carried
exactly the slice-A change. During the review (00:39–00:45) slices B/C began editing *other* files
(`packages/execution/src/{store,worker,service,index,attempt-work-type}.ts`,
`packages/controller/src/{attempt-launch,human-wait,human-decision-store,admission-routing,work-acceptance,work-acceptance-gate-schema,artifact-publish-schema}.ts`);
none of those is reviewed here. Slice-A sources stayed byte-stable (mtimes 00:17–00:25, before B/C), and the `contracts/lib`
rebuild at 00:45 hashes identically to the build the report used, so the test evidence is against the slice-A build. B/C code was
read only to test whether A's contract is consumable (review question 3), not as a review target.

## Findings

### F1 — MAJOR — the typed publish payload has no usable carrier (`body` = payload vs document = body)

`packages/contracts/src/publish.ts:519-521` (command `body` is documented as "the bounded payload bytes"), `:136-140`
(`DesignDocPayload`: "The document itself is the artifact body; this payload is the envelope"), `:141-156` (the payload's
only document-related field is `contentHash`), `:509-535` (no `payload`/`metadata` member and no such field in
`PUBLISH_EVIDENCE_COMMAND_FIELDS`), `:546-554` (`PublishedEvidence` = artifact ref + optional publication),
`packages/contracts/src/artifact.ts:132-159` / `:173-208` (closed `ArtifactMetadata`/`ArtifactPutRequest`, no payload field).

The four typed payloads (`DesignDocPayload`, `ManualReceiptPayload`, `CommandReceiptPayload`, `WebCitationPayload`) are
reachable from nothing that a producer holds. Under one reading the command's `body` **is** the payload bytes, so the
design document / receipt output that the payload hashes is never stored and `contentHash` is the hash of the bytes that
contain it (self-referential). Under the other reading (the payload docblock) the payload is an envelope beside the
artifact body, but the command has only one byte field, `PublishedEvidence` has no payload, `ArtifactPublication` has no
payload, and `ArtifactMetadata` is closed without one — so the attested `checklist` / `command` / `citations` are validated
and then dropped. Plan 28 §C3 requires C3's publisher to perform "typed payload validation" and store the receipt, and C's
write scope (`packages/controller/...`) excludes this file.

Minimal fix: add `readonly payload: PublishEvidencePayload` to `PublishEvidenceCommand` (append to the field list and its
test) and to whatever C3 returns/stores (`PublishedEvidence` or a `PublishEvidenceRecord`), with the existing
`publishEvidencePayloadProblems(kind, payload)` check; or state explicitly and test that `body` is the serialized payload,
and define `contentHash` as the hash of a named subset (or drop it). Do not leave the referent implicit.

### F2 — MINOR — `workTypePlanRefusal` answers "runnable" for a malformed/unreadable work type

`packages/core/src/worktype-plan.ts:100-103` (early `return undefined`), `:88-96` (docblock claims malformed "never resolve[s]
to a plan a caller may run"), `packages/contracts/src/worktype.ts:459-461` (`resolveWorkTypePlan` *does* resolve malformed
input to the `code` plan), `tests/work-type-plan.test.mjs:467-480` (pins the omission; the comment at `:475-477` cites plan 28
§A5 for the opposite rule), plan 28 §A5 line 28 ("`workTypePlanRefusal` … malformed/unreadable ⇒ typed"), and the accepted
guard in the `git diff` of `packages/core/src/finish-criteria.ts` (which refused malformed with
`CAPABILITY_UNSUPPORTED`).

`workTypePlanRefusal('qa')` returns `undefined` while `isRunnableWorkType('qa')` returns `false`; the new guard and the
accepted guard it replaces disagree about the same input. Plan §A5 explicitly requires the typed refusal; the implementation
deviates and does not list it among §6 D1–D5. Today's launch path compensates (slice B's `workTypeClaimRefusal` checks
`GraphTask.workTypeProblem` / malformed before calling the guard, and the worker validates `workType` before admission), so no
live silent-code hole was found; the API remains a trap for a consumer that follows plan §B2/§B3 and uses the guard alone.

Minimal fix: for a non-`undefined` value outside the six, return a typed refusal (`CAPABILITY_UNSUPPORTED` with
`details.reason: 'work-type-unreadable'`, or `CONTRACT_MISMATCH` as `evaluateFinishCriteria` does), and update the docblock
and the test; or amend plan §A5 if the split is intended.

### F3 — MINOR — `ArtifactPublication` cannot represent the ledger row plan §4 and C3 describe

`packages/contracts/src/publish.ts:570-589` and `:578` (`attemptId: AttemptId` required; no `actor`, `taskRevision`,
`workspaceId`, `contentType`, `size`); plan 28 §"Решение о границах" line 15 (row carries `task_revision` (CAS witness) and
`actor`); recon r4 §3.3 `:287-305` (`attempt_id TEXT` nullable for the operator-attested receipt, `actor_kind/actor_id`,
`task_revision`); slice C's in-flight `packages/controller/src/artifact-publish-schema.ts:88-107` writes exactly those columns
(corroboration only — not reviewed).

`publishDeliverable`/`publicationOf` return `ArtifactPublication`, so a later reader cannot see who published or at which
task revision; and C3's operator publish (`PublishEvidenceCommand.attemptId?` optional) must produce a NULL `attempt_id` row
that the contract's required `attemptId` cannot express. C cannot change this file (its scope excludes contracts).

Minimal fix: add `actor: DecisionActor` and `taskRevision: Revision` (and `workspaceId`/`contentType`/`size` if readers need
them) to `ArtifactPublication` + its field list now, and make `attemptId?: AttemptId` (or forbid task-level publications in
the port doc). Additive and cheap before C freezes the read shape.

### F4 — MINOR — `workTypePlanMismatch` treats SQLite `NULL` as "unreadable", while absence means `code`

`packages/core/src/worktype-plan.ts:145-147` (`durableProblem !== undefined || (durable !== undefined && !isWorkType(durable))`),
`packages/contracts/src/worktype.ts:459-461` (`null` resolves `code`), `tests/work-type-plan.test.mjs:488-493` (tests only
`undefined`).

A nullable durable column returns `null`, not `undefined`; a `resumeWaiting` caller forwarding it as `WorkType | undefined`
would refuse every pre-T09 attempt with `work-type-unreadable` instead of treating it as code. Slice B's in-flight
`store.ts` normalizes `NULL`→absent, so this is latent rather than live, but the contract does not say so and D or a future
reader can hit it.

Minimal fix: accept `null` as absent in the mismatch (the resolver already does), or document the required
NULL→`undefined` normalization in the function doc and add a test for both representations.

### F5 — MINOR — `WORK_TYPE_PLANS` puts `non-git-ops` on `isolated-session`, contradicting ADR028's own test expectation

`packages/contracts/src/worktype.ts:403-446` (all six `execution: 'isolated-session'`), `:349-351` ("the execution plan this
build runs for all six types"), ADR028 `.work/architecture/DSH-My-Work-Architecture-v0.2-decisions.md:403`
("`non-git-ops` не создаёт worktree"), plan 28 §"Решение о границах" line 13 (which reads ADR028 as merely *permitting* the
Git path).

The four ADR028 columns are transcribed correctly (see "correct" below); the new `execution` axis is not in ADR028, and for
`non-git-ops` it asserts the opposite of the ADR's stated test. Plan §9 discloses no-worktree execution as a remainder, but
the contract — which B/D implement — records no deviation. A later reader comparing the contract to ADR028 reads drift, and
B will prepare a worktree for `non-git-ops` because the plan says so.

Minimal fix: record the ADR deviation explicitly (an ADR amendment or a docblock note on `WorkTypeExecution`/`WORK_TYPE_PLANS`),
and, if ADR028 is to be honoured, use the axis for a second `no-worktree` execution plan instead of forcing all six onto the
Git-bound plan.

### F6 — MINOR — the red `work-finish` pin is slice A's, not a cross-slice pin, and the plan cannot both keep it and forbid the edit

`tests/work-finish.test.mjs:306-321` (failing `:307`, and `:311` would also fail: `isRunnableWorkType` for the five is now
`true`); plan 28 §A7 line 30 ("Пины `work-finish` … переписываются") vs §"Срез A" write scopes line 32 (which omit
`tests/work-finish.test.mjs`); no B/C/D/E write scope lists the file (B line 42, C line 51, D line 66; E's "pin-файлы" is
generic); report §4.3(a) and D2 call it a cross-slice pin.

The report's framing is wrong for this file: A7 assigns the rewrite to slice A, while A's scope line omits the file, so the
implementer was forced to report instead of edit. The result is a targeted suite red at the end of A, in violation of the
campaign's "targeted sets green" rule, waiting on an owner decision. Separately, the suggested replacement in report §6.D2
drops the still-live `runnableWorkTypeRefusal` assertions (`:312-320`) while three call sites still use the bridge; those
assertions should stay until the bridge is deleted.

Minimal fix (owner): either widen A's write scope / assign the pin to B explicitly, and rewrite `:306-321` into a plan-refusal
pin **plus** the bridge assertions until the bridge is gone; update the file docblock `:21-28`.

### F7 — MINOR — a vacuous test in the new slice suite; the report's "each assertion can fail" is false

`tests/work-type-plan.test.mjs:161-170`, especially `:167-169`:
`for (const acceptance of FINISH_ACCEPTANCE_STATES) assert.ok(FINISH_ACCEPTANCE_STATES.includes(acceptance))` can never fail
for any implementation, and `:165-166` only re-checks the literal `{ state: 'pending' }`'s own key. The test never builds a
`WorkAcceptanceState` with a `decisionId` and never exercises a fifth/negative state. `WORK_ACCEPTANCE_STATE_FIELDS` is also
missing from the frozen-table test `:591-613` (`:592-611`), so its `Object.isFrozen` is not checked by the suite.

The report §A7 line 64 claims "each assertion can fail; no loops over possibly-empty collections"; this test disproves it, and
the real shape C2 must honour (`decisionId?`, the four-state closure) is the part left unpinned.

Minimal fix: build `{ decisionId: 'd-1', state: 'answered' }`, deep-equal its keys to `WORK_ACCEPTANCE_STATE_FIELDS`, assert
the list is frozen, and add a negative (`'approved'` is not in `FINISH_ACCEPTANCE_STATES`); keep the projection test for the
mapping.

### F8 — NIT — the publish command/port envelope is not closed in A; A provides no check C could reuse

`packages/contracts/src/publish.ts:509-535` (`expectedTaskRevision?` optional, so the task-revision CAS plan §C3 requires can
be skipped), `:309` (`PUBLISH_EVIDENCE_BODY_MAX_BYTES` has no consumer — command 14), `:520-521` (`body` is not checked by
`publishEvidencePayloadProblems`, which receives only a payload), `:580`/`:625` (`kind: ArtifactKind` is the full 17-kind set,
not the closed publication set; C's DDL closes it at five, `packages/controller/src/artifact-publish-schema.ts:60-86`).

C can implement the missing checks, but A offers no `publishEvidenceCommandProblems`/body helper and no test that would catch
a missed bound or a bypassed CAS; the optional revision in the contract suggests a non-CAS publish is legal. The report's
"every bound" claim covers the payload fields, not the 64 KiB body.

Minimal fix: add a `publishEvidenceCommandProblems(command)` (or at least `isWithinPublishBodyBound(body)`) beside the payload
validator, make `expectedTaskRevision` required on the command (the recon route already requires it), and either narrow the
deliverable kind or state the required `deliverableKindFor(plan.workType)` check in the port doc.

## Что проверено и сочтено корректным (licenses the verdict)

1. **ADR028 transcription.** `FINISH_CRITERIA` (the accepted T09 table, unchanged by this diff) matches ADR028
   `:383-390` row by row: `code` `diff,test-report` / `build,test,boundary` / `git-merge` / on-integration; `research`
   `worker-report,review-verdict` / `source-citation,claim-support`; `analysis` `worker-report,review-verdict` /
   `claim-support,data-provenance`; `document` `worker-report,design-doc` / `structure,terminology,link-check`; `manual`
   `manual-receipt` / `operator-attested-checklist` / `manual-receipt` / always; `non-git-ops` `worker-report` /
   `command-receipt` / `none` / always. The two ADR "или" alternatives are documented as not expressible in a flat
   `requiredEvidence` list (`worktype.ts:197-214`, unchanged except one stale sentence at `:203-207`).
2. **Derived, not drifted.** `WORK_TYPE_PLANS` (`worktype.ts:403-446`) takes `integration`, `acceptance`, `requiredEvidence`
   by reference from `FINISH_CRITERIA` and adds only `execution`; the suite re-checks the equality per row
   (`tests/work-type-plan.test.mjs:120-133`) and pins the whole literal table (`:62-118`), so a future criteria edit cannot
   leave two truths. The frozen rows and the shared frozen evidence arrays are asserted (`:114-115`), and a failed mutation
   is a real `TypeError` (`:617-624`).
3. **Total resolver.** `resolveWorkTypePlan` returns the exact row for all six, the `code` row for `undefined`, and (defensively)
   for `null`/`''`/`42`/`{}`/`[]` without throwing (`worktype.ts:459-461`; `tests/work-type-plan.test.mjs:136-147`; probe 10).
   "Absent ⇒ `code`" is stated consistently in the module docblock (`:20-24`), the resolver (`:449-455`), `ClaimCommand.workType`
   (`claim.ts:221-232`), `AttemptRecord.workType` (`:291-302`), the core module (`worktype-plan.ts:24-25,79-81,122-123`) and the
   worker admission doc (`worker.ts:256-272`, updated by slice B, out of scope).
4. **Closed and frozen vocabularies.** `WORK_TYPE_EXECUTIONS` (`['isolated-session']`, frozen, negatives tested), `WORK_TYPE_PLAN_FIELDS`,
   the four publish kinds (all existing `ArtifactKind`s; `ARTIFACT_KINDS` still 17 and its last four unchanged), four distinct
   versioned schema ids, four frozen payload field lists, the command/`PublishedEvidence`/`ArtifactPublication`/`DeliverablePublishRequest`
   field lists, and all bounds are frozen and pinned; the forced mutation test proves `Object.freeze` is enforced, not decorative.
5. **No reinterpretation of stored values.** `FINISH_CRITERIA` and `ARTIFACT_KINDS` are untouched by this diff; `HUMAN_GATES`
   appends `'work-acceptance'` last and keeps the five accepted gates in place (`security.ts:171-197`); `DOMAIN_IMPLIED_GATES`
   is unchanged (test `:437-439`); the frozen DB literal `HUMAN_GATE_CHECK` is untouched
   (`packages/controller/src/human-decision-schema.ts:35`) — the red `human-decision:340` test is exactly the "widen via a new
   migration" signal that plan §C1 assigns to C.
6. **Publish closure and validator.** `publishEvidencePayloadProblems` rejects not-an-object, unknown fields, missing fields,
   wrong types, schema mismatch, bad actor (wrong kind / extra key), bad hash (uppercase/63/65/`0x`/non-hex/empty/non-string),
   empty list/item/command, oversized list/item/command/id, and returns frozen problems; the hash pattern is non-global; the
   validator's problem codes and shapes are closed (`publish.ts:329-493`; tests `:230-378`). No free-text field exists beyond the
   bounded attested `command`/`checklist`/`citations`, and the actor is the closed `{kind:'owner', id}`; `PublishEvidenceCommand`
   carries no actor, matching the `HumanDecisionCommand` convention (server-established actor).
7. **Port placement and type-only consumption.** Both ports are interfaces in contracts (`worktype.ts:495-519`,
   `publish.ts:650-679`); `OperationMeta` carries optional `expectedRevision` (`operation.ts:17-32`), so the CAS witness travels
   in `meta`. The execution layer's boundary rule allows `@dsh-mywork/contracts` (value or type — `tests/boundaries.test.mjs:594-621`;
   only `@dsh-mywork/storage` must be type-only), so the execution package can consume both ports type-only; `publish.ts`'s only
   runtime import is `DECISION_ACTOR_KINDS` from `human-decision.ts` inside the same package, adding no cross-package dependency.
   The cited `boundaries.test.mjs:436-496` block is the evidence layer's stricter rule, not the execution rule.
8. **D1 is sound.** `publishDeliverable(request, meta)` with `request = {operationId, taskId, attemptId, workspaceId, kind}`
   matches the `FinishCriteriaPort.factsFor(taskId, attemptId, meta)` convention; `meta.expectedRevision` is the CAS witness and
   the request's `operationId` (integration replay identity) is explicitly the publication key in the doc, so the two operation ids
   are not ambiguous.
9. **Mismatch semantics.** Absent/absent, `code`/absent and every same-type pair are accepted; every cross-type pair, and
   absent↔present in both directions, is refused with `CAPABILITY_UNSUPPORTED`, `details.reason='work-type-plan-mismatch'` and both
   plans named; problem markers and out-of-vocabulary values are refused with `work-type-unreadable` (unreadable wins over mismatch);
   the shape is frozen and the messages are pinned (`worktype-plan.ts:139-181`; tests `:485-537`; probe 10).
10. **Acceptance and deliverable mappings.** `acceptanceFromDecision` maps `pending/answered/expired` and `cancelled→none`,
    absent/`null`/unknown → `none`, and never invents `answered`; `deliverableKindFor` covers all six (`code→diff`,
    `research/analysis→worker-report`, `document→design-doc`, `manual→manual-receipt`, `non-git-ops→undefined`), absent/unreadable
    → `diff`, and every mapped value is a declared `ArtifactKind` (`worktype-plan.ts:204-241`; tests `:539-585`; probe 10). The
    evaluator did not weaken: `research` with full evidence but `pending` is still `FINISH_CRITERIA_UNMET`, accepted at
    `answered` (`tests/work-type-plan.test.mjs:627-657`).
11. **Test quality outside F7.** Every critical assertion has a mutation that kills it (source-level proof, plus the report's M1/M2):
    a plan row's integration change kills `:107-118`; removing `Object.freeze` kills `:114`/`:612`; making the resolver throw for
    `undefined` kills `:140`; mapping `cancelled→expired` kills `:544`; mapping `document→worker-report` kills `:567`; putting
    `work-acceptance` first kills `:427`; accepting an unknown payload field kills `:348`; allowing an uppercase hash kills `:240`;
    changing a bound kills `:257`; weakening `missingFinishAcceptance` kills `:648`. The M1/M2 built-lib mutations are consistent
    with the report: I recomputed the final SHA-256 and both equal the quoted restoration values.
12. **Process, as observed.** At 00:34 the change was inside the declared write scope (six modified + three new files, all listed in
    plan §"Срез A" scope); no staged change, no new commit, HEAD `67f1c23`, branch unchanged; `.claude/` is from October/3 Nov and
    the untracked plan/evidence directories pre-date the slice, so no out-of-scope write is attributable to `impl-core`. The report's
    test counts and locations (19/19, 51/51, 69/69, 26/27 at `work-finish:306`, 16/18 at `human-decision:94/337`) were reproduced
    exactly, and the build/typecheck logs it cites exist with the described content.

## Невоспроизводимые утверждения отчёта

1. **"`tests/work-type-plan.test.mjs`, 19 tests, 607 lines"** (report §A7, line 62). The file has 19 tests but **657 lines**
   (`(Get-Content tests/work-type-plan.test.mjs).Count`). The count is the only wrong number I found in the report.
2. **"each assertion can fail; no loops over possibly-empty collections"** (report §A7, line 64). False for
   `tests/work-type-plan.test.mjs:167-169` (an `X.includes(x)` loop over `X`'s own members can never fail; F7), and weak at `:165-166`.
3. **"plan 28 §C4 assigns them [the two `human-decision` pins] to slice C"** (report §4.3(b)). Plan 28 §C4 line 49 names only
   `:340`; `:103` is not named by any slice, and neither C's write-scope line (51) nor E's (74) lists `tests/human-decision.test.mjs`
   except E2's generic "pin-файлы". The red is legitimately caused by A3 and should be C's/E's, but the assignment is not where the
   report says.
4. **"`publishEvidencePayloadProblems` … enforces … every bound"** (report §A2, line 35). It enforces the payload-field bounds, but
   the 64 KiB `PUBLISH_EVIDENCE_BODY_MAX_BYTES` has **no consumer** outside its definition and the test pin (command 14); the body is
   not part of a payload, so the validator cannot check it. C must enforce it (F8).
5. **"`WORK_TYPE_PLANS` is a literal transcription of ADR028"** (report §A1/§7). True for the four criteria columns and their
   derivation; the fifth (`execution`) column is not in ADR028 and contradicts ADR028 `:403` for `non-git-ops` (F5).
6. **Mutation procedure M1/M2.** I did not reproduce the mutations (that requires editing built files, which this review forbids).
   I verified the *final* built files hash to the report's quoted `43812E…196B` / `40BE89…D55C`, which is consistent with the
   restore claim but does not prove the procedure itself.
7. **`workTypePlanRefusal` docblock: malformed "never resolve[s] to a plan a caller may run"** (`worktype-plan.ts:94-96`). Not
   reproducible: the resolver used two lines below resolves malformed input to the `code` plan (`worktype.ts:459-461`; probe 10).
8. **`claim.ts` line range** (report §A4, `:218-232` / `:288-302`). The added blocks actually start at `:221` / `:291`; the field
   lines are `:232` / `:302`. Cosmetic, but the report's "file:line" evidence is off by a few lines here.

## Что осталось непроверенным и почему

1. **Full workspace `check`** (lint + build + all suites, ~17–18 min) was not run: it is the Lead's gate, it would rebuild the shared
   tree while slices B/C are writing it, and it is outside this review's scope. Lint/format of the new files is therefore unverified.
2. **`tsc --noEmit`** was not re-run for `packages/contracts`/`packages/core`; I inspected `.tmp/t09-a-typecheck.log` (15 projects,
   `tsc --noEmit -p tsconfig.json`) and the built `.d.ts` files. The log text does not carry an explicit exit code.
3. **Mutations M1/M2** were not re-performed (built-file mutation is forbidden here); only the final SHA-256 equality was verified.
4. **B/C/D in-flight code** (appeared 00:39–00:45) is not reviewed. I read C's `artifact-publish-schema.ts` and B's
   `attempt-launch.ts`/`store.ts` only to test whether A's ports/guards are consumable (F3, F2, F4) — their defects, if any, are not
   findings of this review.
5. **The live DSH profile, task board and GUI** were not touched or verified, per the review constraints; no claim is made about them.
6. **The slice prompt/card wording** behind report D3 (no `PublishEvidenceRecord`) is not in the tree, so I could not verify whether the
   prompt really named only `PublishEvidenceCommand` + `PublishedEvidence`; F1 rests on the plan §A2 wording ("Command/Record") and the
   code's own unusable-carrier state, not on the prompt.
7. **Owner decision on F5/F6** (ADR deviation; which slice owns the `work-finish` rewrite) cannot be resolved by reading the tree; those
   two findings are flagged for the owner, not asserted as code bugs.

---

*Read-only review: no repository file was edited, no commit/push/stage was made, no build was run, and the only file written is this
report. Scratch: `.tmp/review-a/` (empty).*
