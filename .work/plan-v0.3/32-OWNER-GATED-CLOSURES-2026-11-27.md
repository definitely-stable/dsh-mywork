# 32 — Owner-gated closures: import, legal hold, doctor sources, archived deep link, verification, 2026-11-27

**Goal.** Close the five owner-gated remnants recorded by plan 31 §9.4 without
inventing a second authority or a second store. The owner decisions are recorded
here as **implemented**; where a guarantee still depends on a deployment's own
evidence producers, that boundary is stated rather than hidden.

**Spec.** [Plan 31](31-STAGE5-REMAINDERS-CLOSURE-2026-11-26.md) §9.4, [plan 24
§1.1](24-STAGE5-CONTINUATION-2026-11-02.md), [ADR-031](../../docs/decisions/ADR-031-hosted-integration.md)
(unchanged; hosted mode remains deferred).

**Date:** 2026-11-27 (Asia/Yekaterinburg). **Status:** implementation slice;
owner acceptance remains separate. Stage 5 is not closed by this plan.

---

## 1. Owner decisions

| ID | Decision now implemented | Boundary that remains true |
|---|---|---|
| D-31-1 | **B — derived-copy import.** `importEvidenceBundle` stores every bundle artifact under a deterministic `imp-…` id and records provenance in `artifact_import`; the bundle audit is never imported. A derived copy carries **no source task/attempt/review ids**, so it cannot satisfy a local task's finish criteria; CLI: `mywork-ops import`. | Authoritative recovery is still the coherent DB backup (`mywork-ops backup`), not an evidence bundle. Original artifact ids, original `createdAt` and audit positions are not restored by design. |
| D-31-2 | **Legal-hold policy + destructive retention.** A durable `legal_hold` table, a conservative reference predicate (publications, reviews, decisions, context snapshots/checkpoints, gate evidence, unsettled attempts, pending decisions, open integrations, audit references), and an explicit `--delete-artifacts`/`--delete-audit` commit. Audit deletion has its own tombstone and conditional guard; both families are backup-first and dry-run by default. | A deployment that has not asked for destructive retention still holds artifacts and audit. Legal holds must be maintained by the operator; the predicate is conservative, not a substitute for legal advice. |
| D-31-3 | **Read-only sources.** The controller captures a profile fingerprint at mount and the doctor reports drift by re-reading the same files; the model-request call journal records the provider error code, so `model-request.quota` counts quota failures from durable evidence. | A profile that never existed is `unknown`, not `ok`; a build that has no call journal says `unknown`. Neither check writes the profile or the store. |
| D-31-4 | **Server-side archive marker + live browser acceptance.** The Beads adapter's `lookup` maps its own `tombstone` status to `archived`; the board exposes `GET /api/mywork/v1/board/task`, and the panel distinguishes archived/absent/unknown. `scripts/browser-acceptance.mjs` drives the built bundle in headless Chrome. | A graph without a lookup source still answers `unknown`; the UI never infers archive from a missing card. Headless Chrome is not a human visual review. |
| D-31-5 | **Global verification enforcement.** `enforceVerification` defaults to `true` in the application, the plugin config and `createEvidenceFinishCriteria`; `false` is the explicit historical opt-out. The E2E matrix proves all six work types with real verification evidence. | A deployment whose gates use names outside the ADR028 verification vocabulary (`build`/`test`/`boundary`) will now be refused at `done`; that is the intended enforcement, and renaming gates or opting out is the deployment's decision. |

## 2. What changed

### 2.1 D-31-1 — derived-copy import

- `packages/evidence/src/import-schema.ts`: `artifact_import` table, allocated
  migration `artifact-import`.
- `packages/evidence/src/import.ts`: deterministic `imp-` ids,
  `planEvidenceImport` (dry-run) and `importEvidenceBundle` (one transaction,
  provenance row per artifact, conflict refuses the whole import, redacted
  copies require `--allow-redacted`, replay skips). Derived copies carry no
  live task/attempt/review ids: the bundle is inspection evidence, not a
  substitute for a local attempt's finish criteria. Workflow readers also
  exclude any `artifact_import` row, so a copy written by an earlier build with
  source ids still cannot satisfy local criteria.
- Controller allocation tail and CLI `import` (dry-run default; `--commit
  --backup` for a write; live lease refuses).

### 2.2 D-31-2 — legal hold and destructive retention

- `packages/controller/src/legal-hold-schema.ts` / `legal-hold.ts`: durable
  holds on artifact, audit, task, attempt or workspace; release is one-way. The
  migration also recreates both conditional delete guards with the active-hold
  predicate, so a tombstone plus direct SQL cannot bypass a hold.
- `packages/evidence/src/audit-retention.ts`: `audit_tombstone` and a
  conditional delete guard; the update/REPLACE guards remain.
- `packages/controller/src/retention.ts`: destructive reports/counts,
  legal-hold predicate, backup-first `applyRetention`, one transaction for the
  destructive families (both inspections taken before either delete).
- CLI `legal-hold` and `retention --delete-artifacts --delete-audit
  --artifact-older-than --audit-older-than`.

The predicate protects, in addition to explicit holds:

- published artifacts (`artifact_publish`);
- review package/approval/verdict references;
- human-decision documents;
- integration gate/refusal references;
- context snapshots, checkpoints, diffs, worker reports, review verdicts,
  gate results/decisions, and published deliverable kinds;
- audit rows that name a held artifact, a pending decision, an unsettled attempt
  or an open integration (and audit rows with no resolvable task/attempt);
- audit rows still referenced by the append-only record.

### 2.3 D-31-3 — doctor sources

- `packages/controller/src/profile-fingerprint.ts` reads
  `<DSH_HOME>/settings.yaml`, `profiles/*/package.json` and
  `profiles/*/cordis.patch.yml`, bounded and read-only; the mount captures a
  baseline and `profile.fingerprint` reports `none`/`changed`/`unknown`.
- `model_request_call.outcome` keeps a stable provider code
  (`error:QUOTA`, `error:ACCOUNT_QUOTA`); `model-request.quota` reports the count
  and last occurrence from the call journal.

### 2.4 D-31-4 — archived deep link and browser acceptance

- Contracts: `TaskGraphPort.lookup?`, `TaskLookup`, `BoardTaskAvailability`.
- Beads adapter: `lookup` maps `tombstone` to `archived`, Beads' own "not found"
  to `absent`, and everything else to `unknown`.
- Board: `BoardReadService.taskAvailability` (snapshot first, graph second) and
  `GET /api/mywork/v1/board/task`.
- Web: the feed watches the URL task, asks the route when the snapshot lacks it,
  and the notice carries `data-mw-deeplink-state` with `archived`/`absent`/
  `unknown` words; en+ru dictionaries updated.
- `scripts/browser-acceptance.mjs` + `tests/browser-acceptance.test.mjs`:
  headless Chrome renders the built bundle through all three URL scenarios;
  the test skips when Chrome or the DSH React checkout is absent.

### 2.5 D-31-5 — verification enforcement

- `Config.enforceVerification` default `true`; `apply` passes it through.
- `MyWorkApplicationOptions.enforceVerification` default `true`; the finish
  criteria provider evaluates verification names unless explicitly `false`.
- Doctor reports `on (all work types)` by default and `off` only on opt-out.
- Work-types E2E now uses real `build`/`test`/`boundary` gates for `code` and
  real `web-citation`/`command-receipt` evidence for `research`/`non-git-ops`.
  Pipeline suites whose fixtures use non-vocabulary gates opt out explicitly.
## 3. Verification

| Check | Result |
|---|---|
| `tests/evidence-import.test.mjs` | 4/4 PASS |
| `tests/legal-hold-retention.test.mjs` | 6/6 PASS |
| `tests/doctor-profile.test.mjs` | 4/4 PASS |
| `tests/board-task-availability.test.mjs` | 4/4 PASS |
| `tests/browser-acceptance.test.mjs` | 1/1 PASS (headless Chrome) |
| `tests/mywork-ops.test.mjs` | 9/9 PASS |
| `tests/work-types-e2e.test.mjs` | 12/12 PASS |
| Targeted regression set (app-store, instance-migration, model-request, ui-attributes, web-routes, web-publish, integration-gate-continuation, review-pipeline-composed) | 112/112 PASS |
| Full canonical gate | recorded in the evidence report and `gate/check.log` |

## 4. Boundaries

- Stage 5 remains open for T05 remainder, T11/T12/T14/T19/T20, plugin-market
  publication and the owner's live visual acceptance. This campaign closes only
  D-31-1…D-31-5.
- Destructive retention is available but not automatic: an operator must name
  the families and provide a backup. Artifacts and audit are otherwise held.
- `archived` is the task graph's `tombstone` status; a board snapshot still
  contains only visible zones. A deep link to a task outside a future filtered
  view is `unknown` unless the graph says otherwise.
- Global verification enforcement can refuse `done` in deployments whose gates
  are named outside the ADR028 vocabulary. That is a deliberate consequence of
  D-31-5, not a defect; the opt-out is explicit.
