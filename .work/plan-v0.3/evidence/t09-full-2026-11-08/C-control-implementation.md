# T09 full — Slice C (work-acceptance gate + publish runtime): implementation evidence

**Owner:** `impl-control` (task-3)
**Status:** READY_FOR_REVIEW — implementation + tests green; no acceptance is issued here.
**Date:** 2026-11-09 (Asia/Yekaterinburg)
**Plan:** `.work/plan-v0.3/28-FULL-T09-2026-11-08.md` §C (C1–C4), boundaries §2/§9; recon `.tmp/t09-recon/r3-human-decision.md` §1–§7, `r4-artifacts.md` §3.3/§5/§6, `r5-tests-pins.md` §3b/§3c.

## 1. Baseline / dependency gate

- Branch `stage5/board-surface`, HEAD **`67f1c23af40df2f33242f8a40488429f3a62b27b`** (`git rev-parse HEAD`).
- The tree is shared and uncommitted: slice A (contracts/core, `impl-core`, including the A-review contract fixes announced as `FIXES_APPLIED`) and slice B (execution + `controller/attempt-launch.ts`/`human-wait.ts`, `impl-exec`) are in the working tree next to this slice. **Nothing was committed or pushed by this slice.**
- Slice C was implemented against the **final** slice-A publish contract (carrier rule: `PublishEvidenceCommand.body` is the UTF-8 JSON of the kind's typed payload and those exact bytes are the stored artifact; `PUBLICATION_KINDS`; closed `ArtifactPublication` with **required** `taskRevision`/`actor` and **optional** `attemptId`; `DELIVERABLE_KINDS`; optional `expectedTaskRevision`). The earlier envelope-shape draft of this slice was discarded when `impl-core`'s F1/F3/F8 fixes landed; the intermediate red runs are listed in §3 for honesty, not as evidence. The C-review delta round (§8) keeps the same contract and fixes the seven findings without a contract change.
- Scope respected: no edits to `packages/controller/src/app.ts`, `integration.ts`, `integration-continuation.ts`, `integration-resume.ts`, `packages/execution/**`, plan/README docs, or the live DSH profile/board.

## 2. What was done (C1–C4)

### C1 — the `work-acceptance` gate migration (new module, frozen literals)

- **`packages/controller/src/work-acceptance-gate-schema.ts` (new)**
  - `:33` `WORK_ACCEPTANCE_GATE_SCHEMA_NAME = 'work-acceptance-gate'`, `:36` `WORK_ACCEPTANCE_GATE_ALLOCATION_KEY` (journal name and allocator key are frozen literals, as every other allocated migration).
  - `:48` `HUMAN_GATE_ACCEPTANCE_CHECK = "('dependency-upgrade', 'schema-migration', 'security-change', 'release', 'production-access', 'work-acceptance')"` — the first schema's literal with the one appended value, written out rather than derived from `HUMAN_GATES`.
  - `:61` `createWorkAcceptanceGateMigration(version)` → `rebuildTable(context, { table: HUMAN_DECISION_TABLE, rewrite: sql => replaceOnce(sql, HUMAN_GATE_CHECK, HUMAN_GATE_ACCEPTANCE_CHECK) })`.
  - `HUMAN_GATE_CHECK` in `human-decision-schema.ts` is **not edited** (the file is untouched by this slice); the widened literal lives beside the migration that uses it, per `integration-cancel-schema.ts`/`human-wait-schema.ts` precedent. A gate list that grows again needs another migration of this shape.
- **`packages/controller/src/human-decision-store.ts`** — additive read `latestDecisionOfGate(taskId, gate)` (`:139` interface, `:525` implementation): one statement over the existing `human_decision_task` index, newest-created first. No migration and no new column. It is the gate-filtered read the acceptance projection needs (`latestDecision` is gate-blind and would return a `release` decision for the same task).
- **Pin update `tests/human-decision.test.mjs`** — the harness now opens the database with the widened migration list (`openWidenedState`, tolerant of the composition root carrying the migration after slice D); the tripwire test (`:337` in the old file) asserts: the frozen first literal is unchanged, `HUMAN_GATE_ACCEPTANCE_CHECK` equals the contract's `HUMAN_GATES` list, the live `sqlite_master` DDL contains the widened CHECK, the migration is in the journal at the allocator's version, the widened table admits `work-acceptance` through the existing store, and an undeclared gate is still refused. The contract-list pin at the top of the file now includes `work-acceptance`.

### C2 — the acceptance producer (`WorkAcceptancePort`)

- **`packages/controller/src/work-acceptance.ts` (new)**
  - `:83` `DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS = 24h`; `:86` `WORK_ACCEPTANCE_GATE = 'work-acceptance'`; `:89` `WORK_ACCEPTANCE_CHOICES = ['accept']` (accept-only — `FinishAcceptanceState` has no rejection state, r3 §5.4).
  - `:116` `workAcceptanceDecisionId(attemptId) = 'accept-' + sha256('work-acceptance:' + attemptId)[0:32]`; `:129` `workAcceptanceOperationId(attemptId) = 'accept:' + sha256(...)` — the store's `request_operation_id` replay identity.
  - `:289` `createWorkAcceptance({store, graph, clock, currentEpoch?, decisions?, requestedBy?, deadlineMs?})` implements `WorkAcceptancePort`:
    - `request` (`:404`): shape/plan guard (`resolveWorkTypePlan(workType).acceptance === 'always'`, else `CONTRACT_MISMATCH reason: acceptance-not-required`), store resolver (`ADAPTER_UNAVAILABLE`), lease fence (`LEASE_LOST` before read/write, like `integration-approval.ts:333-349`), read-before-write of the task's newest `work-acceptance` decision (idempotent: a retried finalize, a crash, or a later attempt answers the existing question instead of filing a second one), task read for the workspace, **attempt read**: the claimed attempt must belong to this task/workspace (`SECURITY_DENIED` `foreign-attempt`/`foreign-workspace`) and be **settled** (`ATTEMPT_TERMINAL_STATES`); an active attempt is refused `TASK_CONFLICT details.reason: 'attempt-not-settled'` so the port itself guarantees no delivery prompt can be steered (C-review F2). A missing attempt row is allowed (no row means no delivery can be written; the finalize path has one). Then `requestDecision` with `bindings {taskId, attemptId, requestedBy?}`; a racing `TASK_CONFLICT`/`OPERATION_ID_REUSED` is healed by re-reading the newest decision.
    - `read` (`:485`): the task's newest `work-acceptance` decision projected to `FinishAcceptanceState` via core `acceptanceFromDecision`; a `pending` decision past its deadline reports `expired` from the clock before the sweep revises the row (same rule as `integration-approval.ts:248-255`).
    - No live-session delivery intent is created, and the port now **enforces** that no live attempt can be bound (F2); `requestedBy` is optional and deliberately never the owner identity the answer route stamps (a self-request would make the acceptance unanswerable; `answerHumanDecision` refuses self-approval).

### C3 — the `artifact_publish` ledger (allocator-tail migration factory)

- **`packages/controller/src/artifact-publish-schema.ts` (new)**
  - `:56` `ARTIFACT_PUBLISH_SCHEMA_NAME = 'artifact-publish'`, `:59` allocation key, `:62` table name.
  - `:71` `ARTIFACT_PUBLISH_KINDS = [...PUBLICATION_KINDS]` (contract's five: four publishable evidence kinds + `worker-report`); `:80` frozen `ARTIFACT_PUBLISH_KIND_CHECK` literal equals it (pinned by test); `:94` frozen `ARTIFACT_PUBLISH_ACTOR_CHECK = "('owner')"` = `DECISION_ACTOR_KINDS`.
  - DDL (`:96`–`:119`): `publish_id PK`, `operation_id NOT NULL UNIQUE`, `workspace_id`, `task_id`, `attempt_id` (nullable), `kind CHECK`, `artifact_id`, `content_hash CHECK(length=64)`, `version CHECK(>=1)`, `task_revision CHECK(>=1)`, `actor_kind/actor_id`, `content_type`, `size`, `published_at`, plus **`UNIQUE (task_id, kind, version)`** (version CAS) and **`UNIQUE (task_id, kind, content_hash)`** (idempotent re-publish); indexes `artifact_publish_task (task_id, kind, version DESC)` and `artifact_publish_workspace (workspace_id, published_at)`.
  - `:126` `createArtifactPublishMigration(version)` — plain additive `CREATE TABLE` + indexes in one `up`; version from the allocator only. Slice D appends it (and the gate migration) to `ALLOCATED_MIGRATIONS`.

### C4 — the publish runtime (two seams, one transaction shape)

- **`packages/contracts/src/audit.ts`** — appended `'artifact.published'` to `AuditEventType` + `AUDIT_EVENT_TYPES` (`:82`, `:106`); `tests/evidence.test.mjs:462` pin updated 20 → 21 with the comment. No event (`outbox`) type was added — see §5.
- **`packages/controller/src/publish.ts` (new)**
  - Shared runtime deps: `{store: () => MyWorkStore|undefined, graph: () => TaskGraphPort|undefined, clock, currentEpoch?}`; lease fence before every write (`LEASE_LOST`), `ADAPTER_UNAVAILABLE` for a closed store / missing graph, task read for workspace + revision.
  - **`createEvidencePublisher` (`:798`) / `publishEvidence(command, actor, meta)` (`:813`)** — the operator application command:
    - carrier rule (`payloadRefusal`): body must be UTF-8 JSON, a plain object, pass the contracts' pure `publishEvidencePayloadProblems(kind, parsed)` (closed fields + per-kind bounds), and its identity fields (`taskId`, `operationId`, `attemptId`, `actor`) must equal the command's and the **server-established** `DecisionActor`'s — compared **field by field**, never as serialized JSON, so a schema-valid `actor: {id, kind}` key order is accepted (C-review F3). A document that names another task/operation/attempt/principal is refused rather than stored. The publisher hashes **the exact bytes it stores** (`bodyHashOf` → `sha256Hex`), never an input hash (the contract removed `contentHash` from payloads).
    - closed kind allowlist: only the four `PUBLISH_EVIDENCE_KINDS`; bounds: non-empty body and `<= PUBLISH_EVIDENCE_BODY_MAX_BYTES` (64 KiB, the contract's constant).
    - task-revision CAS: `expectedTaskRevision ?? meta.expectedRevision` present ⇒ compare against the graph revision (`STALE_REVISION`); absent ⇒ the current revision is recorded in `task_revision`.
    - **replay before CAS** (C-review F6): the operation-id replay lookup runs first, so a retry of an already-published operation with an old observation answers its record instead of `STALE_REVISION`; the CAS is the witness of a new publication only. Then the identity check runs **before** the same-content shortcut (C-review F5), so a body naming a foreign identity can never be laundered through an already-published row; the remaining same-content path is byte-identical replay and answers the stored pair. One transaction: `putArtifact` (deterministic artifact id `publish-<kind>-<operationId>` folded by `evidenceIdentifier`, bytes = command body, taskId/attemptId set) + `artifact_publish` row (version `MAX+1` per task+kind, actor = server actor) + `artifact.published` audit row naming the artifact. **No outbox event.**
  - **`createArtifactPublication` / `publishDeliverable(request, meta)`** — the `ArtifactPublishPort` the non-Git integrator calls:
    - request shape: ids bounded, `request.kind` must be a `DELIVERABLE_KINDS` member **and** a `PUBLICATION_KINDS` member (`diff` is the code deliverable and lands through Git — refused with `kind-not-allowed`).
    - **replay before CAS** (F6): a retried integration operation answers its publication even after the task revision moved; then task read; task workspace must equal `request.workspaceId` (`SECURITY_DENIED`); **attempt scope** (C-review F4): the claimed attempt must exist (`CONTRACT_MISMATCH details.reason: 'attempt-not-found'`), belong to this task/workspace (`SECURITY_DENIED` `foreign-attempt`/`foreign-workspace`) and be settled (`TASK_CONFLICT details.reason: 'attempt-not-settled'`); `meta.expectedRevision` is the task-revision CAS (`STALE_REVISION`), else the current revision is recorded.
    - source artifact (`sourceArtifactOf`): one query over `artifacts` for `kind = request.kind AND task_id = ? AND (attempt_id = ? OR attempt_id IS NULL)`, preferring the exact attempt, then the newest task-level row; `findArtifact` re-hashes the bytes and the metadata is checked against kind/task/attempt/workspace. No bytes travel through the port.
    - idempotent same-content publish (first record stands — the operator-evidence-then-integration double publish of one document; **F1 handoff:** that integration operation has no ledger row of its own, so replay/finalize must use the publication returned by `publishDeliverable`, not `publicationOf(integrationOperationId)`), version `MAX+1` per `(task, kind)`, one transaction with the ledger row + audit. Actor: `deps.publisher` (a required server-established `DecisionActor` owner) — the producing attempt travels in `attempt_id`.
  - **`publicationOf(operationId, meta)`** — read-only replay read; `undefined` when no publication row carries that operation id (and `undefined` for a cross-seam integration operation whose bytes the operator already published — F1).
  - Deterministic ids: `artifactPublishId = 'publish:' + sha256('artifact-publish:' + operationId)` (`:180`), `publishArtifactId` (`:193`), `publicationAuditId` (`:198`).
- **`packages/controller/src/index.ts`** — additive exports only: gate-schema literals/factory, acceptance producer + ids/constants/types, ledger literals/factory, publish runtime + ids/types (`:890`–`:950`).

### Tests (new + pins)

- **`tests/work-acceptance.test.mjs` (new, 11 tests)** — C1 gate literal/migration/journal/index replay; C1 legacy-database upgrade (deployed DB refuses the new gate before the migration, then gains it, keeps the legacy decision byte-for-byte and the recorded versions, `PRAGMA user_version` moves, legacy list gapless, reopened journal consistent, full-T09 tail equals the plan-D3 four); C2 producer identity/deadline/bindings/idempotency/store-closed/lease/graph/missing-task; answer → `answered` readable and `evaluateFinishCriteria('research'|'manual', …)` satisfied; pending→expired projection before the sweep + sweep-once; **F2: settled attempt ⇒ zero `decision_delivery` rows and no delivery event; running/waiting-human attempt ⇒ `TASK_CONFLICT attempt-not-settled` with zero decisions/delivery/events; foreign attempt ⇒ `SECURITY_DENIED foreign-attempt`**; Q-14 replay/stale/second-answer/late-answer; cold restart; self-approval (`requestedBy`).
- **`tests/artifact-publish.test.mjs` (new, 19 tests)** — ledger DDL/vocabulary/constraint pins (operation-id replay, version CAS, content-hash idempotency, kind CHECK, actor CHECK); carrier rule (bytes = stored artifact, output identity = sha256 of bytes, identity agreement, closed fields, bounds); replay/reused id; CAS/lease/actor; store/graph closed; task-level publish; deliverable publication (source resolution/scope, version increments, content idempotency, replay, `publicationOf`, workspace scope, `diff` refusal, task-level source fallback, worker-report kind); publisher wiring identity; audit retention; cold restart; **delta tests: F1 cross-seam operator→integration publication returns the operator record (design-doc + manual-receipt) and `publicationOf(integrationOp)` is undefined; F3 reversed `{id, kind}` actor order accepted, foreign actor refused; F4 missing/foreign-task/foreign-workspace/live attempt refusals; F5 foreign-identity body cannot be laundered through an existing row; F6 replay answers its record before the CAS on both seams.**
- **Pins updated:** `tests/human-decision.test.mjs` (contract list + frozen-vs-effective CHECK tripwire + widened harness; legacy path unchanged), `tests/evidence.test.mjs` (audit type count 20 → 21).
- **Negative controls embedded** (each proves the mechanism can fail): old DB cannot store `work-acceptance` before the migration and still refuses an undeclared gate after it; refused publishes store nothing; invalid/oversized payloads; reused operation ids; stale revisions; lease loss; foreign workspace/attempt/kind; a published artifact is not pruned while the audit names it.

## 3. Commands and exit codes

Environment preamble (pinned): `PATH` prepends Node v24.22.1, `TEMP/TMP` outside the repo, `npm_execpath` = pnpm. Every mutate→build→test batch ran under `node .tmp/gate-lock.mjs acquire --owner impl-control --timeout 1800` … `release` (the gate lock was waited for, never stolen; shared-tree contention retried).

### 3.1 Initial C verification (pre-D wiring, on the final A contract)

| # | Command | Exit | Result / log |
|---|---|---|---|
| 1 | `node node_modules/typescript/bin/tsc --noEmit -p packages/controller/tsconfig.json` | **0** | on the pre-D tree (02:02 build) |
| 2 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` | **0** | `.tmp/t09-c-build-final.log` |
| 3 | `node scripts/run-tests.mjs <9 suites: work-acceptance, artifact-publish, human-decision, human-decision-commands, human-decision-routes, decision-delivery, evidence, work-type-plan, boundaries>` | **0** | `.tmp/t09-c-focused-final.log` — tests 156 / pass 156 / fail 0 |
| 4 | `node scripts/run-tests.mjs tests/work-acceptance.test.mjs tests/artifact-publish.test.mjs tests/human-decision.test.mjs tests/evidence.test.mjs` | **0** | `.tmp/t09-c-focused-6.log` — tests 64 / pass 64 / fail 0 |

### 3.2 Delta verification (C-review fixes applied; final state, on D's wired tree)

| # | Command | Exit | Result / log |
|---|---|---|---|
| 5 | `node node_modules/typescript/bin/tsc --noEmit -p .tmp/delta/tsconfig.c.json` (C modules + transitive imports, scratch config) | **0** | C closure typechecks while D edits `app.ts`/`integration*.ts` |
| 6 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` | **0** | `.tmp/t09-c-delta-build-2.log` (includes D's `app.ts` wiring + the four-migration tail) |
| 7 | `node .tmp/delta/probe-migrate.mjs` (fresh-DB probe: book + canonical list, open a brand-new DB) | **0** | `.tmp/t09-c-delta-probe.log` — all **35** migrations (29 allocated; tail `32:attempt-work-type`, `33:work-acceptance-gate`, `34:artifact-publish`, `35:integration-work-types`), `opened at 35` |
| 8 | `node scripts/run-tests.mjs tests/work-acceptance.test.mjs tests/artifact-publish.test.mjs tests/human-decision.test.mjs tests/evidence.test.mjs` (delta focused batch) | **0** | `.tmp/t09-c-delta-focused-4.log` — tests **70 / pass 70 / fail 0** |
| 9 | `node scripts/run-tests.mjs <the same 9-suite neighbour batch>` | **0** | `.tmp/t09-c-delta-neighbours.log` — tests **165 / pass 165 / fail 0** |

- **Shared-tree retry (not a code failure):** an earlier final attempt returned exit **3** with `with-build-lock: gave up waiting for "workspace" after 180000 ms` (another agent's build lock); retried after release → **0**. During the delta round, the first fresh-DB open failed at `migration 27 (integration-cancelled)` because slice D's in-flight `integration-schema.ts` had a double-parenthesized strategy CHECK (`IN (('merge-no-ff', 'rebase'))`); reported to Lead/D, fixed by D in their own file, not edited here. One delta test run then had a single red in the F6 test because the fixture reused the same-content artifact (the F1 handoff path); the test fixture was corrected (distinct newer source artifact) and the final run is row 8.
- **Intermediate red runs are recorded, not evidence:** before `FIXES_APPLIED`, the publisher tests encoded the discarded envelope shape (input `contentHash`) and were red by construction; they were adapted and are green. The numbers above are on the final contract.
- **Not run by this slice (campaign/Lead gate):** full `node … workspace check`, `smoke.mjs`, the migration-count pins (`app-store`, `instance-migration`, `model-request`), and the composed six-type E2E (slice E). See §5.

### Source fingerprint (sha256 of the changed/new files, delta state)

```
e1da7b6793c4311b5d5dda5ff4b408d6f20721a021c30b71491b10232b0c2990  packages/controller/src/work-acceptance-gate-schema.ts
4ec349ae79c84b29380b98d5d973b1933f55542ea538274d811f410db306a5e2  packages/controller/src/work-acceptance.ts
003b880b91d2105e32035ed21a2c0cfd9ec852eaf932097f4d1de92d3169c234  packages/controller/src/artifact-publish-schema.ts
135d6561d5e2e4b67a1ea47f4f994c0dc240681192dbdff4b7b021d515ad948f  packages/controller/src/publish.ts
686770eb3262a05d8358c17eebdd7af31dfefb4ec437015913d7e2badc6b57ab  packages/controller/src/human-decision-store.ts
bddffed30d51be5dfbfa6a014545720a9b0fbc0a26535ac420ad5ae1c165e45a  packages/controller/src/index.ts
163ddcac4db8f1ece345e114b59f1daa238f1d42fcc8562ab7b22f7e69c46ce6  packages/contracts/src/audit.ts
e3baa50b61219bdf5cadabe869d32e9cc2b21a82c6ee07e453778682a867a98f  tests/work-acceptance.test.mjs
4391cb7a0235e0f1ecc61a1ff50e42820e277a652bcad7882d8d5db6ae0b3ec1  tests/artifact-publish.test.mjs
8d9ac589e9f2f222cd3ab2bdf3ddc31cc499ad677058b313b00c893b5e43322d  tests/human-decision.test.mjs
91ce3f300cff891453c2ef5d04be85e2817819d7e1dd93350cd4db7300b4cc70  tests/evidence.test.mjs
combined file: .tmp/t09-c-fingerprint.txt → ce26206f5fd61d05c1df4d9a6eb4b00ba131b1118b2a3535a32b9990ca532f9a
```

`packages/controller/src/index.ts` now also carries slice D's additive exports (same file, D's wiring); the C export blocks are unchanged. The other hashes changed only where the delta fixes are (publish.ts, work-acceptance.ts, both C test files); the migration schema, the store read, the audit type and the two pin files are untouched by the delta.

## 4. Evidence excerpts

- Gate: the widened migration is journaled under `work-acceptance-gate` at the allocator's version; the rebuilt `human_decision` SQL contains `gate IN ('dependency-upgrade', …, 'work-acceptance')`; `human_decision_queue`/`human_decision_task` are replayed; an undeclared gate still raises a CHECK error.
- Legacy upgrade: a `release` decision written by the deployed schema survives the rebuild and reads back identical; the pre-migration DB refuses `work-acceptance` (`ADAPTER_UNAVAILABLE` from the store's CHECK), the upgraded DB admits it; every previously recorded migration name@version is preserved in order.
- Acceptance: `request` files exactly one decision (deterministic decision id/op id, `choices: ['accept']`, `reasonRequired: []`, deadline `now + 24h`, bindings task+attempt); a second request returns the same decision and writes nothing; answer via the ordinary decision store yields `answered` and `evaluateFinishCriteria` passes for `always` types; pending past the deadline reports `expired` before the sweep, the sweep writes it once, `evaluateFinishCriteria` reports `observed: 'expired'`; zero `decision_delivery` rows and only `gate.asked`/`gate.decided` events.
- Publish: `publishEvidence` stores exactly the command bytes (`artifact.bytes === command.body`, hash = `sha256(body)`), one ledger row (version 1, `task_revision` 3, actor owner/owner-1) and one `artifact.published` audit row naming the artifact; replay returns the same pair with no new row/audit/artifact; a reused operation id is `OPERATION_ID_REUSED`; version increments per kind; payload identity mismatch/unknown field/oversized body/lease loss/stale revision are typed refusals and store nothing; `publishDeliverable` publishes an existing artifact (no bytes through the port), versions per `(task, kind)`, replays by operation id, is idempotent for the same content, refuses a foreign workspace/attempt/kind, and `publicationOf` answers `undefined` for an operation that published nothing.

## 5. Boundaries / limitations stated honestly

1. **Wiring is slice D's.** The migration factories were not in `ALLOCATED_MIGRATIONS` when this slice landed (`app.ts` is outside this slice's write scope); slice D now appends the whole full-T09 tail (`attempt-work-type`, `work-acceptance-gate`, `artifact-publish`, `integration-work-types`) and wires the ports/command, and `createEvidenceFinishCriteria` is being given the acceptance projection there. The tests construct the migration list explicitly: `migrationsWithFullT09`/`openWidenedState` tolerate the composition root carrying the same factories, and the legacy-upgrade helper withholds the full plan-D3 tail by version (see §8 F7). Cross-slice migration pins (`tests/app-store.test.mjs`, `scripts/smoke.mjs`, `tests/instance-migration.test.mjs`, `tests/model-request.test.mjs`) were **green while `app.ts` was untouched** and will need slice D/E renumbering once its wiring is built; they are not edited here.
2. **No outbox event** is written by a publication (documented in `publish.ts`): adding a `published` event type would be new event vocabulary the plan's boundary does not need; the durable fact is the ledger row + audit row the completion path reads.
3. **Actor attribution is owner-only.** The contract's `DecisionActor` is `{kind:'owner', id}`; the ledger's `actor_kind` CHECK mirrors `DECISION_ACTOR_KINDS` (`'owner'`), and `createArtifactPublication` **requires** a server-established `publisher: DecisionActor` at wiring (the embedded deployment's precedent is `{kind:'owner', id:'owner'}`). A deliverable publication is not a human attestation; the producing attempt is carried in `attempt_id` (Lead accepted this decision). A worker principal would be a contract change + a migration.
4. **Double-publish semantics (accepted cross-slice rule, C-review F1).** `UNIQUE (task_id, kind, content_hash)` makes publishing the same bytes one fact. An integration publication of bytes an operator already published via `publishEvidence` is idempotent and returns the **operator's** row, so `publicationOf(integrationOperationId)` is `undefined` for that integration operation. The integrator's replay/finalize path **MUST use the publication returned by `publishDeliverable`** (the call is idempotent) rather than relying on `publicationOf` in the double-publish case; Lead accepted the rule and updated the plan D1 wording. A cross-seam test now pins the behaviour (operator design-doc/manual-receipt → integration publication → operator row returned, one ledger row, `publicationOf(integrationOp) === undefined`). No alias row is added.
5. **One acceptance question per task.** The producer reads the task's newest `work-acceptance` decision before writing, so a retried finalize, a crash, or a later attempt of the same task answers the existing question instead of filling the inbox twice. `expired` and `cancelled` are reported, never re-asked — expiry re-request is a stated remainder (plan 28 §9). The projection is task-level: `attemptId` is part of the request identity and of the decision bindings, not a read filter.
6. **No live-attempt delivery — now enforced by the port (C-review F2).** `createWorkAcceptance.request` reads the claimed attempt and refuses to bind an active one (`TASK_CONFLICT details.reason: 'attempt-not-settled'`, for `running`/`waiting-human`/any non-terminal state), so an answered acceptance cannot create a `decision_delivery` row or a `gate.delivery.requested` prompt for a live session. A settled attempt's answer writes zero delivery rows/events (negative control in the suite); a missing attempt row is allowed because no delivery can be written without one. This replaces the earlier weak test that only observed a DB without any attempt row.
7. **`publishedEvidence.publication` is always populated** by this implementation (the ledger row is always written); the contract keeps the field optional. A task-level publish records `attempt_id NULL` and its publication carries no `attemptId` (the fixed contract made it optional).
8. **Stricter-than-schema identity check:** `publishEvidence` refuses a body whose payload `taskId`/`operationId`/`attemptId`/`actor` differs from the command/server actor (`payload-identity-mismatch`), in addition to the contracts' closed-shape check. This is deliberate (an immutable document must not claim an identity the server did not establish) and is a reviewer target.
9. **No separate mutation run** in this slice: the focused acceptance did not require it; negative controls are embedded in both suites (§2). The full gate, smoke and composed E2E belong to the campaign/Lead and slices D/E.
10. **Not claimed:** full T09, the non-Git integrator dispatch/finalize, the six-type E2E, the GUI/HTTP publish route (T17), expiry re-request, verification evaluator. No live profile/board/plan/README was touched.

## 6. Deviations and decisions the reviewer should target

- **D1 — widened literal placement.** `HUMAN_GATE_ACCEPTANCE_CHECK` lives in the new `work-acceptance-gate-schema.ts`, not beside `HUMAN_GATE_CHECK` in `human-decision-schema.ts`; the latter is untouched. Chosen because the precedent for "same table, later build" is a separate module (`human-wait-schema.ts`, `integration-cancel-schema.ts`) and it keeps the first migration's module frozen end-to-end.
- **D2 — `latestDecisionOfGate` ordering is newest-created, not pending-first.** The acceptance reader wants the state of the newest question; `latestDecision`'s pending-first precedence is the board-attention rule for a mixed decision stream. Both are one-statement reads over the same index.
- **D3 — deliverable publisher identity is a required dependency**, not an optional default: a publication with no attributable publisher would be a record nobody stands behind. Slice D must supply `{kind:'owner', id:'owner'}` (or the deployment's owner identity); a missing/invalid one throws `TypeError` at composition (fail at wiring, not at publish).
- **D4 — content-idempotent reuse returns the first record** (operator's row) rather than minting a second version; see §5.4 for the `publicationOf` consequence.
- **D5 — source-artifact resolution** prefers the exact attempt over a task-level artifact (`ORDER BY (attempt_id = ?) DESC, created_at DESC, artifact_id DESC`); a task-level operator receipt is a legitimate source, another attempt's artifact is not. The port's `request.kind` is checked against both `DELIVERABLE_KINDS` and `PUBLICATION_KINDS`.
- **D6 — the audit row makes published artifacts permanently undeletable** (the retention guard refuses an artifact named by an audit entry). Deliberate: a publication is long-lived evidence; the consequence is stated in `publish.ts` and `artifact-publish-schema.ts`.
- **D7 — `tests/human-decision.test.mjs` harness now opens the widened schema.** The file's other 17 tests are unchanged and green; the tripwire keeps the frozen old literal asserted explicitly rather than dropping it.
- **D8 — the new ledger kind vocabulary is exactly the contract's `PUBLICATION_KINDS`** (five) and the actor vocabulary exactly `DECISION_ACTOR_KINDS` (`'owner'`), re-exported/derived from the contracts rather than duplicated; the frozen DDL literals are pinned equal by test.

## 7. Reviewer risk targets (what is most likely to be wrong)

1. **Migration correctness on an existing database**: `rebuildTable` on `human_decision` must keep rows/indexes and fail loudly if the stored literal is not the one expected; the legacy-upgrade test is the proof, but a hand-edited/older schema is only covered by `replaceOnce`'s refusal semantics.
2. **The content-unique + two-seam interaction** (§5.4): whether slice D/E expectations match "integration publication of an operator-published document returns the operator's row".
3. **The carrier identity check** (§5.8): the intended producer flow must build the payload with the same actor/ids it passes next to the command; a producer that stamps a different actor will be refused (intended, but a wiring trap for D/E).
4. **The one-question-per-task semantics** (§5.5) and the task-level projection, against slice D's continuation expectations.
5. **`createArtifactPublication`'s required publisher** (§5.3/D3) — D wiring must pass the deployment owner identity.
6. **Version/source ordering**: version allocation inside the publishing transaction; source resolution preference; both are covered by tests but are the places a concurrency or ordering change would bite.
7. **Tests' forward compatibility with slice D wiring** — fixed in the delta round (C-review F7): the legacy-upgrade helper withholds the **explicit plan-D3 four** (`attempt-work-type`, `work-acceptance-gate`, `artifact-publish`, `integration-work-types`) and everything after them by version, asserts the four-name list, the gapless legacy journal, and that the reopened full list carries exactly that tail. A migration landing after them (slice E) therefore cannot leave the legacy probe `migration-journal-inconsistent`.

---

## 8. Delta fixes (C-review)

Review: `.work/plan-v0.3/evidence/t09-full-2026-11-08/C-review.md` — **PASS WITH FINDINGS** (F1 P1, F2/F3/F4 P2, F5/F6/F7 P3). All seven findings were addressed inside the C files; no contract change, and no edits to `app.ts`/`integration*.ts`/`integrator.ts`/`execution/**` (slice D's scope).

### F1 (P1) — cross-seam double publish: accepted design, now pinned and handed off explicitly

- `packages/controller/src/publish.ts` module docblock and the `publicationOf` doc now state that an integration operation that re-publishes bytes an operator already published has no ledger row of its own, and that the integrator's **replay/finalize path MUST use the publication returned by `publishDeliverable`** (idempotent), not `publicationOf(integrationOperationId)`; Lead accepted the rule and updated plan D1's wording. No alias row was added.
- New test `F1: a cross-seam publication of operator-published bytes returns the operator record and writes no second row`: operator `publishEvidence` design-doc and manual-receipt → `publishDeliverable` of the same source bytes returns the operator's publication (same `publishId`/`version`/`hash`/`operationId`), exactly one ledger row per deliverable, `publicationOf(integrationOp) === undefined`, and a second `publishDeliverable` call replays the same record.

### F2 (P2) — the acceptance port now refuses a live attempt instead of trusting the caller

- `work-acceptance.ts request` reads the claimed attempt from the store: a foreign task/workspace is `SECURITY_DENIED` (`foreign-attempt`/`foreign-workspace`); any non-terminal state (`ATTEMPT_TERMINAL_STATES` complement: `running`, `waiting-human`, `settled`-preceding states) is `TASK_CONFLICT` with `details.reason: 'attempt-not-settled'`; a missing row is allowed (no delivery can be written without one, and the finalize path has one). The module docblock states the guard.
- The weak "no delivery owed" test was replaced by two real negative controls: a settled attempt's answer writes zero `decision_delivery` rows and no `gate.delivery.requested` event; `running` and `waiting-human` attempts are refused with zero decisions/delivery/events; a foreign attempt is refused before anything is filed.

### F3 (P2) — actor identity is compared field by field

- `payloadRefusal` now compares `taskId`/`operationId`/`attemptId` as scalars and `actor.kind`/`actor.id` separately — never `JSON.stringify` — so property order (which is not part of the closed schema) cannot refuse a valid payload. New test: `actor: {id, kind}` is accepted while a genuinely foreign actor is still `payload-identity-mismatch`.

### F4 (P2) — `publishDeliverable` validates the claimed attempt

- Before writing, the port requires the claimed attempt to exist (`CONTRACT_MISMATCH details.reason: 'attempt-not-found'`), belong to the request's task/workspace (`SECURITY_DENIED`), and be settled (`TASK_CONFLICT details.reason: 'attempt-not-settled'`). The test harness now records a settled attempt row (as the claim saga would), and a dedicated test covers all four refusal shapes plus the successful settled publish. `publishEvidence` keeps its plan-C3 scope: the attempt is attribution, not a publication precondition there (stated boundary, unchanged from the accepted contract).

### F5 (P3) — identity is checked before the same-content shortcut

- `payloadRefusal` moved before the `rowOfContent` shortcut in `publishEvidence`, so a body naming a foreign operation/attempt/actor can never be laundered through an already-published row. New test: bytes of `op-first` presented under `op-second` are refused `payload-identity-mismatch` (no new row, no `publicationOf('op-second')`), while the true replay still answers the stored record.

### F6 (P3) — replay is checked before the task-revision CAS

- Both seams now run a store-read replay lookup **before** the task read/CAS (and re-check the race inside the write transaction). A retried operation with an old `expectedTaskRevision`/`expectedRevision` answers its stored record; the CAS is the witness of a new publication only. New test covers both seams: replay after the task revision moved returns the record, a genuinely new publish at the stale observation is still `STALE_REVISION`.

### F7 (P3) — the legacy-upgrade helper withholds the full T09 tail

- `tests/work-acceptance.test.mjs` now carries the explicit plan-D3 four (`attempt-work-type`, `work-acceptance-gate`, `artifact-publish`, `integration-work-types`) and withholds them **plus every later migration by version**, so a migration landing after them cannot leave the legacy probe `migration-journal-inconsistent`. The test asserts the four-name list, a gapless legacy journal, and that the reopened full list carries exactly that tail in order. Names/factories coordinated with slice D (`integration-strategies-schema.ts`; the fresh-DB migration failure from the in-flight `integration-schema.ts` double-paren edit was reported and fixed by D, not edited here).

### Report corrections requested by the reviewer

1. §5.1 — the cross-slice migration pins were **green** while `app.ts` was untouched; they will need D/E renumbering only once D's wiring is built. Wording corrected.
2. §1 — `ArtifactPublication.taskRevision`/`actor` are **required** in the final contract, `attemptId` is optional. Corrected.
3. §3 — the `tsc -p packages/controller` claim belonged to the pre-D tree; during D's in-flight edits the C closure is typechecked with a scratch tsconfig (`.tmp/delta/tsconfig.c.json`, exit 0) and the real build is the delta verification run (§8.3).
4. §2 — "helpers tolerate slice D wiring" narrowed to `migrationsWithFullT09`/`openWidenedState`; the legacy helper is now explicitly tail-aware (F7).
5. §2/§4 — the earlier delivery test observed a DB with no attempt row; replaced by real settled/live controls (F2).

### §8.3 Delta verification commands and exit codes (final state)

Run on the shared tree after slice D's fresh-DB fix, under the cross-agent gate lock (waited for, not stolen). Environment preamble as §3 (Node v24.22.1, TEMP/TMP outside the repo).

| # | Command | Exit | Result / log |
|---|---|---|---|
| 1 | `node node_modules/typescript/bin/tsc --noEmit -p .tmp/delta/tsconfig.c.json` (C closure + transitive imports) | **0** | C modules typecheck while D edits the composition |
| 2 | `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs build` | **0** | `.tmp/t09-c-delta-build-2.log` |
| 3 | `node .tmp/delta/probe-migrate.mjs` (fresh-DB probe) | **0** | `.tmp/t09-c-delta-probe.log` — 35 migrations, tail `32:attempt-work-type`, `33:work-acceptance-gate`, `34:artifact-publish`, `35:integration-work-types`; `opened at 35` |
| 4 | `node scripts/run-tests.mjs tests/work-acceptance.test.mjs tests/artifact-publish.test.mjs tests/human-decision.test.mjs tests/evidence.test.mjs` | **0** | `.tmp/t09-c-delta-focused-4.log` — tests **70 / pass 70 / fail 0** |
| 5 | `node scripts/run-tests.mjs tests/work-acceptance.test.mjs tests/artifact-publish.test.mjs tests/human-decision.test.mjs tests/human-decision-commands.test.mjs tests/human-decision-routes.test.mjs tests/decision-delivery.test.mjs tests/evidence.test.mjs tests/work-type-plan.test.mjs tests/boundaries.test.mjs` | **0** | `.tmp/t09-c-delta-neighbours.log` — tests **165 / pass 165 / fail 0** |

- One delta test run was red in the new F6 test because its fixture published a deliverable whose bytes the evidence seam had already published (the F1 same-content handoff, so no integration row existed); the fixture now stores a distinct, newer source artifact. Final run is row 4.
- The initial fresh-DB failure (`migration 27 (integration-cancelled)`, cause `row value misused`) came from slice D's in-flight double-parenthesized strategy CHECK in `execution/src/integration-schema.ts`; it was reported to Lead/D, fixed by D in their file, and is not edited here.
- Not run: full `workspace check`, `smoke`, migration-count pins, composed E2E (campaign/Lead and slices D/E).

---

**Status: READY_FOR_REVIEW (C-review fixes applied)** — C-review F1–F7 addressed; final delta state: C closure typecheck exit 0, workspace build exit 0, fresh-DB probe exit 0 (35 migrations, full-T09 tail applied), delta focused batch **70/70** green, neighbour batch **165/165** green. Report corrections from the review are applied above. No acceptance is issued here; no commit/push was made; no files outside the C write scope were edited.
