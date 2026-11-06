# T10 — authoritative facts, live session links, card details and on-demand evidence

**Card:** shared task `task-3` (slice C of `.work/plan-v0.3/26-STAGE5-TAILS-2026-11-06.md`).
**Base:** `974009b91b85fb3277a4961a611fa02ca34f0c0a` (branch `stage5/board-surface`).
**Mode:** execute (author); no commit, no push, no branch/worktree; shared working tree with sibling sessions (`impl-budget`, `impl-worktypes`).
**Status:** `READY_FOR_REVIEW` — round-1 independent review returned FAIL (F1 blocker + F2–F6 minors + NITs); fixes applied and re-gated, awaiting re-review. Not accepted (acceptance belongs to the owner).

## 1. Baseline and dependency check

- `git rev-parse HEAD` → `974009b…`; at claim time `git status --short --untracked-files=no` was empty (only pre-existing untracked plan/evidence material and `.claude/`).
- The accepted plan is `26-STAGE5-TAILS-2026-11-06.md` slice C (lines 30–38) with Interfaces line 44 and Acceptance line 52; the accepted GUI composition is `24-STAGE5-CONTINUATION-2026-11-02.md` §1.1 lines 41–45 (six visible lanes, one inspector, no second panel).
- Dependencies are accepted slices already in the base: T05-D2a/D2b, T08 (attention facts, resolve-attention, delivery, resume), GUI adoption/polish. No unaccepted dependency is assumed: the new facts read only stores that exist in the base (`ReviewQueue`, `HumanDecisionStore`, `IntegrationComposition`, `InstanceBindingStore`, `AgentLivenessPort`, `ArtifactStore`).
- The tree is shared: `packages/controller/src/index.ts` and `app.ts` are hot files also edited by `impl-budget`/`impl-worktypes`; my hunks there are additive and minimal, and the final diff of those files contains their hunks too.

## 2. What was done

### C1 — one batched authoritative-facts seam

- `packages/controller/src/board-read.ts`: `BoardReadOptions.attemptsOf` and `.attentionOf` were **replaced** by one seam,
  `factsOf(tasks): ReadonlyMap<TaskId, BoardTaskFacts> | Promise<…>`, called once per board read with every card. A throwing seam costs every card's facts, never the snapshot.
- `packages/controller/src/board-facts.ts` (new): `createBoardFactsReader(sources)` answers every family with **one batched statement over the owning store's existing table and index** (review fix F1), never one statement per card:
  - attempt + count — review queue `attemptsForTasks(ids)` (one `task_id IN (…)` statement over `attempt`); current attempt = the unsettled one, else the latest row;
  - latest review — review queue `latestClaimsForTasks(ids)` (one `task_id IN (…)` statement over `review_claim`, latest `updatedAt` per task);
  - latest decision — human-decision store `latestDecisionsForTasks(ids)` (one `task_id IN (…)` statement over `human_decision`, same "pending first, then newest" precedence as the single-task read);
  - latest integration operation — integration ledger `operationsForTasks(ids)` (one `task_id IN (…)` statement over `integration_operation`, newest `updated_at` per task);
  - evidence refs — review queue `evidenceForReviews(reviewIds)` + `approvalsForReviews(reviewIds)` (two bounded `review_id IN (…)` statements over the claim table's evidence/approval columns; two statements because the family carries both the package and its approval artifact);
  - session links — durable instance bindings (`openBindings`, one all-open-bindings read in the base) + liveness port (see C2).
  - Bound: `BOARD_FACTS_MAX_TASKS` = 200, like attention; cards past the bound carry no facts (the rest of the card still renders). The batch call carries at most those 200 ids; ids are bound parameters, never interpolated.
  - Per-family `try` isolation: a family that cannot be read is recorded as `unavailable` (never "read and empty" — review fix F2), a family that answered is named even when the card has no such fact. Every bounded card carries `provenance` so the inspector can tell "no attempt" from "the queue could not be read".
  - The dead `board_placement` columns are not read anywhere in this module.
- `packages/core/src/board.ts`: `BoardTaskFacts` gained additive optional fields (`attempt`, `review`, `decision`, `integration`, `evidence`, `sessions`, `provenance`); `projectBoardSnapshot` copies them onto the card in **any** state (a finished card still shows the attempt that produced it). Every timestamp inside a fact is a stored clock reading; the projection reads no clock, so the snapshot stays byte-identical for the same rows (see C5 test and mutation D).
- `packages/contracts/src/board.ts`: additive fact contracts (`BoardAttemptFact`, `BoardReviewFact`, `BoardDecisionFact`, `BoardIntegrationFact`, `BoardFactProvenance`, `BoardTaskFactsProvenance`), the `BoardCard` fields, the evidence display vocabulary (`EvidenceDisplayKind`, `EVIDENCE_DISPLAY_KINDS`, total `evidenceDisplayKindOf`) and the bounds. No existing field was reinterpreted.

### C2 — live session links

- Producer: open `runtime_binding` row (attempt id) ∧ `AgentLivenessPort.isLive` ∧ attempt `settledAt === undefined`.
  `active` is true only when all three are proven; otherwise `active: false` plus an additive `activeReason`:
  `live` / `attempt-settled` / `session-gone` / `liveness-unknown`.
- `liveness-unknown` is the fourth, additive reason for "the deployment cannot answer the liveness question": the plan's truth table names three reasons, and reading an unknown port as `session-gone` would be a lie. `active` is false in that case.
- A closed binding is not a link (only `openBindings()` is read); a binding of another task's attempt is attributed to that task by the attempt mapping and never to this card; a binding without an attempt id is not attributed at all. `roleId` is omitted (no store records the role in the binding). `startedAt` is documented as **the binding write clock** (`openedAt`), not the session's own start.
- Bound: `BOARD_CARD_SESSIONS_MAX` = 2, newest first.

### C3 — guarded navigation

- `packages/web/src/client/index.ts`: `ClientContext.get?(name)` added as an optional lookup; `createSessionNavigation(ctx)` resolves `uiWorkspace`, `sessions`, `workspaces` through it **per call** (never a hard `inject`; `inject` remains `['slots','locale']`). Membership follows the platform's own rule (`sessionLinkState`): `loading` / `archived` / `unavailable` / `available`, plus `unverified` when the services are absent.
- The only navigation is the supported `uiWorkspace.openSession(sessionId)`, and only after membership is proven; a Host that throws for an unknown session is caught and reported as not opened. No URL is ever constructed.
- The plugin still mounts and renders without any Host services; the inspector chip is then disabled with the `unverified` reason.

### C4 — details in the single inspector + on-demand evidence bodies

- `packages/web/src/client/view.ts`: the existing `Inspector` (still the only one — tests assert exactly one `data-mw-inspector`) now shows: attempt count / current attempt state / live-vs-settled, latest review id+state, latest decision id+state+choice, integration operation id+state+landed head, per-family provenance, the existing refusal/recovery reasons (`moveReason`, attention trigger + capability), the session chip (C3), and the latest review's evidence refs. Footer commands are unchanged: only the server-published capability + `snapshot.commands`.
- `packages/web/src/client/feed.ts`: `createEvidenceBodies(env)` — one body per artifact, read on demand from `GET api/mywork/v1/board/evidence?workspaceId=…&taskId=…&artifactId=…`; loading / loaded / refused states, bounded memory (`EVIDENCE_BODIES_MAX` = 32), no automatic retry.
- `packages/controller/src/web-routes.ts`: new exact route `BOARD_EVIDENCE_PATH = '/api/mywork/v1/board/evidence'`; method → fence (the platform's `connection.requestRejection`, before any store touch) → exactly-one `workspaceId`/`taskId`/`artifactId` parse → reader. Refusals map to stable statuses: `404 not-found`, `403 forbidden`, `403 evidence-kind-not-allowed`, `413 payload-too-large`, `415 unsupported-media-type`, `503 unavailable`; a throwing reader is `500 internal` without its message. Route is mounted only when a reader is composed (production composes it in `index.ts`; absent store answers `503`).
- `packages/controller/src/board-facts.ts`: `createBoardEvidenceReader` — **task AND workspace scope** (`metadata.taskId === taskId` and `metadata.workspaceId === workspaceId`; a foreign-task, foreign-workspace or global artifact is refused — review fix F5, because the evidence store is shared per DSH home), text-kind allowlist (`BOARD_EVIDENCE_KINDS`), byte bound (`BOARD_EVIDENCE_MAX_BYTES` = 256 KiB), UTF-8 decoding with `fatal` (binary is `not-text`), and the store's own hash verification (`find`). Bodies never enter the snapshot.
- `packages/web/src/client/locales.ts`: en+ru dictionaries extended with the same closed key set (session states/reasons, detail rows, attempt/review/decision/integration state words, evidence display classes, provenance names); the existing B-29 test pins "same key set, none empty".

### C5 — regressions and pins

New suites: `tests/board-facts.test.mjs` (22 tests: C1 seam shape, **F1 structural batch test** — one call per family per snapshot with all 200 ids, no per-card calls; bound; family isolation and F2 "unavailable, never read-and-empty"; **N1** evidence unavailable when reviews were not read; provenance; attempt/review selection incl. **N5** the updatedAt-vs-requestedAt divergence; evidence bound; display-class mapping; F3 per-card isolation where it remains (attention trigger); F4 attention past the facts bound; reader freeze; a real-schema run of the new batched SQL (**N6**: attempts, integration, claims, evidence+approval, decisions, incl. **N2** unreadable-first-decision-row parity); plus C4 reader scope/allowlist/byte-bound/refusal tests incl. **F5 foreign workspace**) and `tests/board-session-link.test.mjs` (15 tests: C2 truth table incl. foreign/closed bindings, throwing liveness and **F6 three-binding non-vacuous bound**; C3 navigation states, Host-throw, mount-without-services, inspector chip, card marker only).
Updated pins: `tests/board-read.test.mjs` (4 T10 tests replacing the `attemptsOf`/`attentionOf` pins), `tests/board-snapshot.test.mjs` (4 T10 tests: facts in any state incl. the card's `workspaceId`, absent fields stay absent, clock-free byte identity, fingerprint movement), `tests/web-board.test.mjs` (3 T10 tests: facts+provenance+evidence rows incl. **F7** distinct attempt labels and **F8/N4** the display-class anchor + exact localised word, on-demand body scoped by workspace, refusal), `tests/web-routes.test.mjs` (6 T10 tests: route composition/count, fence-before-store, envelope+headers, query/method validation incl. the required workspace, refusal→status map, throwing reader), `tests/ui-attributes.test.mjs` (**15** new `data-mw-*` anchors), `tests/lib/web-bundle.mjs` (fake context `services`/`get`).
`tests/board-attention-facts.test.mjs` and `tests/ui-package.test.mjs` needed **no** change and stay green: the attention adapter (`attentionFactsOf`/`createAttentionReader`) is still exported and consumed by the new reader, and the browser half's `inject` stays `['slots','locale']` (the Host services are optional `ctx.get`, not hard injections).
Route-set pins outside `web-routes.test.mjs` (Lead-routed finding from `impl-budget`): `tests/board-mount.test.mjs` — the exact mounted set now asserts `exact ${controller.BOARD_EVIDENCE_PATH}` explicitly, the pinned literal `/api/mywork/v1/board/evidence`, `web.disposed` 7→8 and late-mount `routes.size` 7→8. No other route-set/count pin exists outside those two files (grep: `routes.size|routes.keys|web.disposed` in `tests/`).
`tests/attention-composed.test.mjs` (outside the card's listed test scopes but broken by the seam replacement, updated in the same change): `attentionOf:` → `factsOf:` in the composed board, and the boot test now asserts `app.boardFacts` (provenance `unavailable` before the lease, real capability after it) instead of the removed `app.attentionFacts`.

## 3. Changed files (my hunks)

Production (T10 first round): `packages/contracts/src/board.ts`, `packages/core/src/board.ts`, `packages/controller/src/board-read.ts`, `packages/controller/src/board-facts.ts` (new), `packages/controller/src/app.ts` (`attentionFacts` surface → `boardFacts`), `packages/controller/src/index.ts` (`factsOf` wiring, evidence reader + route option, exports), `packages/controller/src/web-routes.ts`, `packages/web/src/client/{index,view,feed,locales,face.d}.ts`.
Production (review-fix round, F1/F5): `packages/execution/src/store.ts` (`attemptsForTasks` — one `task_id IN (…)` statement), `packages/execution/src/review-queue.ts` (`attemptsForTasks`, `latestClaimsForTasks`, `evidenceForReviews`, `approvalsForReviews`), `packages/execution/src/integration-schema.ts` + `packages/execution/src/index.ts` (`latestIntegrationOperationsForTasks`), `packages/controller/src/human-decision-store.ts` (`latestDecisionsForTasks`), `packages/controller/src/integration.ts` (`operationsForTasks`). These store files are outside the card's original write scopes but are exactly what F1 required (the review directed the fix); they are additive methods over existing tables/indexes, no migration, no DDL, no index change.
Production (round-3 N1/N2/N3/N4): `packages/controller/src/board-facts.ts` (`claims: LatestClaims | undefined` dependency for the evidence family), `packages/controller/src/human-decision-store.ts` (`seen` set before parsing), `packages/execution/src/store.ts` (JSDoc + scan boundary), `packages/execution/src/review-queue.ts` + `packages/controller/src/board-facts.ts` (N5 wording), `packages/web/src/client/view.ts` (`data-mw-evidence-class` anchor).
Tests: `tests/board-facts.test.mjs` (new), `tests/board-session-link.test.mjs` (new), `tests/board-read.test.mjs`, `tests/board-snapshot.test.mjs`, `tests/web-board.test.mjs`, `tests/web-routes.test.mjs`, `tests/ui-attributes.test.mjs`, `tests/board-mount.test.mjs`, `tests/attention-composed.test.mjs`, `tests/lib/web-bundle.mjs`.
Scratch: `.tmp/t10/` only (logs/probe; gitignored). `.claude/`, plan docs 24/25/26, README, §1.1 and other evidence files untouched.

## 4. Exact commands and exit codes

All build/test batches were run under the cross-agent lock (`.tmp/gate-lock.mjs acquire --owner impl-surface` / `release`), with external `TEMP/TMP` (`C:\Users\Dmitry\AppData\Local\Temp`).

| # | Command | Exit | Observation |
|---|---|---|---|
| 1 | `corepack pnpm run typecheck` (pre-fix) | 1 | `AttemptRecord` not exported by execution, stale `byId` — fixed |
| 2 | `corepack pnpm run typecheck` | 0 | 15 projects clean |
| 3 | `node scripts/run-tests.mjs tests/board-facts.test.mjs tests/board-session-link.test.mjs` (base libs) | 1 | RED: new seam/route absent (`TypeError`), suite red |
| 4 | same two suites, pre-fix build | 1 | RED (behavioural): `.tmp/t10/red-new-suites.log`, 10 failing tests / 21 `✖` lines — fields flattened instead of nested (`review`/`decision`/`integration`/`evidence`/`sessions`), provenance wrong on an all-throwing family, C2 links missing |
| 5 | `corepack pnpm run build` | 0 | workspace build |
| 6 | same two suites, post-fix | 0 | GREEN |
| 7 | `corepack pnpm run build` + broad pin batch (board-read, board-snapshot, board-attention-facts, web-board, web-routes, ui-attributes, board-mount, attention-composed) | 0 / 0 | all green after the pin updates |
| 8 | wide affected batch (app-\*, attention-\*, board-\*, boundaries, controller-lifecycle, human-wait-lifecycle, scheduler-instances-source, ui-package, web-\*) | 0 | `.tmp/t10/wide1.log` |
| 9 | final: `corepack pnpm run typecheck` | 0 | `.tmp/t10/final-typecheck.log` |
| 10 | final: `corepack pnpm run build` | 0 | `.tmp/t10/final-build.log` |
| 11 | final targeted batch: `node scripts/run-tests.mjs tests/board-facts.test.mjs tests/board-session-link.test.mjs tests/board-read.test.mjs tests/board-snapshot.test.mjs tests/board-attention-facts.test.mjs tests/web-board.test.mjs tests/web-routes.test.mjs tests/ui-attributes.test.mjs tests/board-mount.test.mjs tests/attention-composed.test.mjs` | 0 | **198 tests, 198 pass, 0 fail** (`ℹ fail 0`, duration 4.1 s), `.tmp/t10/final-targeted.log` |
| 12 | final wide batch (33 suites incl. all of the above) | 0 | **526 tests, 526 pass, 0 fail** (duration 31.1 s), `.tmp/t10/final-wide.log` |
| 13 | review fixes: `corepack pnpm run typecheck` | 0 | `.tmp/t10/fix-typecheck1.log` |
| 14 | review fixes: `corepack pnpm run build` | 0 | `.tmp/t10/fix-build1.log` |
| 15 | review fixes: targeted 10-suite batch (same list as #11) | 0 | **202 tests, 202 pass, 0 fail** (duration 3.8 s), `.tmp/t10/fix-tests1.log` |
| 16 | review fixes, final: `corepack pnpm run typecheck` | 0 | `.tmp/t10/fix2-typecheck.log` (the last re-gate; earlier `.tmp/t10/fix-final-typecheck.log` also 0) |
| 17 | review fixes, final: `corepack pnpm run build` | 0 | `.tmp/t10/fix2-build.log` (the last re-gate; earlier `.tmp/t10/fix-final-build.log` also 0) |
| 18 | review fixes, final targeted 10-suite batch | 0 | **203 tests, 203 pass, 0 fail**, `.tmp/t10/fix2-targeted.log` |
| 19 | review fixes, final wide batch (25 suites: app-\*, attention-\*, board-\*, boundaries, controller-lifecycle, human-wait-lifecycle, scheduler-instances-source, ui-package, web-\*, integration-composition, integrator-finalize, review-queue) | 0 | **357 tests, 357 pass, 0 fail** (duration 39.8 s), `.tmp/t10/fix2-wide.log` |
| 20 | round-3 deltas: `corepack pnpm run typecheck` | 0 | `.tmp/t10/n-typecheck1.log` |
| 21 | round-3 deltas: `corepack pnpm run build` | 0 | `.tmp/t10/n-build1.log` |
| 22 | round-3 deltas: `node scripts/run-tests.mjs tests/board-facts.test.mjs tests/board-session-link.test.mjs tests/web-board.test.mjs` (targeted only, as instructed) | 0 | **71 tests, 71 pass, 0 fail**, `.tmp/t10/n-tests1.log` |
| 23 | round-3 mutation N1 (evidence treats `undefined` claims as empty; controller build exit 0) | 1 | `tests/board-facts.test.mjs` red on the N1 test: `+ 'review-queue' - 'unavailable'`, `.tmp/t10/n-mut-N1-test.log`; restored |
| 24 | round-3 mutation N4 (evidence class span removed; web build exit 0) | 1 | `tests/web-board.test.mjs` red on the class-anchor assertion: `+ [] - ['diff', …]`, `.tmp/t10/n-mut-N4-test.log`; restored |
| 25 | round-3 final: `corepack pnpm run build` + the same 3 targeted suites | 0 / 0 | **71 tests, 71 pass, 0 fail**, `.tmp/t10/n-build-final.log` + `.tmp/t10/n-tests-final.log` |

## 5. Evidence excerpts

- Final targeted batch tail (`.tmp/t10/final-targeted.log`):
  `ℹ tests 198 / ℹ pass 198 / ℹ fail 0 / ℹ cancelled 0 / ℹ skipped 0 / ℹ todo 0`.
- RED (`.tmp/t10/red-new-suites.log`, pre-fix build), e.g.:
  `✖ C1: one batched read answers every fact family… AssertionError: actual undefined, expected { requestedAt: 200, reviewId: 'R-1', … }` — the review family was spread flat instead of nested under `review`; the same shape bug hit `decision`/`integration`/`evidence`/`sessions`;
  `✖ C1: a failing family costs its own fields only… + 'human-decisions' - 'unavailable'` — an all-throwing store was reported as read;
  `✖ C2: an open binding, a live session and an unsettled attempt make the live link…` — the session family was flattened.
- GREEN after the fix (same suites): all 31 tests pass; C3 navigation tests are green from the built bundle.
- Mutation controls (each: mutate source → filtered package build → targeted suite red → restore → rebuild → green):
  - **A — liveness removed** (`liveness = undefined` after resolution; controller build exit 0): `tests/board-session-link.test.mjs` exit 1 — the live-link test got `active: false, activeReason: 'liveness-unknown'`, and the `session-gone` case got `liveness-unknown` instead of `session-gone`. Killed.
  - **B — evidence byte bound removed** (`metadata.size > maxBytes` disabled; controller build exit 0): `tests/board-facts.test.mjs` exit 1 — the byte-bound test expected `payload-too-large`, got `undefined` (body served). Killed.
  - **C — batch disabled** (`readMany` returns an empty map; controller build exit 0): `tests/board-facts.test.mjs` exit 1 (8 failing facts tests), while `tests/board-read.test.mjs` exit 0 — the board degrades to cards without facts, it does not crash. Killed, and the degradation is exactly the intended one.
  - **D — a read clock in a fact** (projector stamped a monotonically increasing `readAt` into the attempt fact; core build exit 0): `tests/board-snapshot.test.mjs` exit 1 — the clock-free byte-identity test failed (`+ actual - expected` on the zone/card bytes) plus the two fact-shape tests. Killed. (A first attempt with `Date.now()` did not move the clock between two projections in the same millisecond; the control was strengthened to a moving counter so it cannot pass by luck.)
- Route-set pin (Lead-routed): `tests/board-mount.test.mjs` asserts the exact set including `exact /api/mywork/v1/board/evidence` (via the exported `controller.BOARD_EVIDENCE_PATH` plus the pinned literal) and the exact counts 8/8; it passes in the final targeted batch.
- Review-fix round mutation controls (same procedure: mutate source → filtered package build → targeted suite red → restore → rebuild → green):
  - **E — one family back to a per-card loop (F1's required mutation)** (`readDecisions` calls `decisions.latestDecision(task.id)` per card instead of `latestDecisionsForTasks(ids)`; controller build exit 0): `tests/board-facts.test.mjs` exit 1 — the F1 structural test failed with `decisions: one call per snapshot, never one per card — 0 !== 2` (the batched call disappeared; a per-card loop cannot satisfy the test). Killed. This proves the F1 test distinguishes batch from per-card, which the old per-card assertions did not.
  - **F4 — attention read over the cut list** (`attentionFactsOf(...)(bounded)` instead of `(tasks)`; controller build exit 0): `tests/board-facts.test.mjs` exit 1 — `the card past the fact bound still carries its attention fact`. Killed.
  - **F5 — workspace scope removed** (`metadata.workspaceId !== request.workspaceId && false`; controller build exit 0): `tests/board-facts.test.mjs` exit 1 — the foreign-workspace artifact was served (`undefined` instead of `forbidden`). Killed.
  - After restoring E/F4/F5 the full fix gate is green (rows 16–19 above).
- Round-3 delta mutation controls (targeted only, one gate window):
  - **N1 — empty claims substituted for "not read"** (`readEvidence`: `if (claims === undefined) claims = new Map()`; controller build exit 0): `tests/board-facts.test.mjs` exit 1 — `the evidence family cannot claim a read that did not happen: + 'review-queue' - 'unavailable'`. Killed.
  - **N4 — evidence class span removed** (view renders only the raw label; web build exit 0): `tests/web-board.test.mjs` exit 1 — `every evidence ref is anchored with its display class: + [] - ['diff', …]`. Killed.
  - Restored, rebuilt, re-ran the three targeted suites: 71/71 green (rows 20–25 above).

## 6. Review fixes (round 2 — independent review returned FAIL)

Round-1 review confirmed the truth table, clock-free snapshot, guarded navigation, single inspector, locales and structural pins, and killed its own byte-bound/liveness mutations. It failed C1's core acceptance and found minors. Fixes, in the tree, no commit:

- **F1 (BLOCKER) — true batched reads per family.** Replaced the five per-card loops with one batched statement per family over the owning stores' existing tables/indexes: `ReviewQueue.attemptsForTasks/latestClaimsForTasks/evidenceForReviews/approvalsForReviews`, `HumanDecisionStore.latestDecisionsForTasks`, `IntegrationComposition.operationsForTasks`, and the shared `attemptsForTasks` helper in `execution/src/store.ts`; `integration-schema.ts` gained `latestIntegrationOperationsForTasks`. All are additive methods over existing DDL/indexes (no migration, no new index); ids are bound `IN (…)` parameters capped by the 200-card bound. The old per-card assertions were replaced by the F1 structural test (one call per family per snapshot carrying all ids; no `queueOf`/`attemptsOf` per-card calls on a board without attention cards) and the per-card comment/claim was removed from the report and the module doc. A real-schema test exercises the new SQL against the actual DDL (attempts + latest integration; the other three are the same `IN (…)` shape over their own tables). The reviewer's required RED mutation (one family back to a per-card loop) is recorded as mutation E above.
- **F2 — no invented `attemptCount: 0`.** The per-card `catch` that published `attemptCount: 0` with provenance `review-queue` is gone: a batched family either answers (the count is true) or throws (provenance `unavailable`, no count field). Test: "a family that cannot be read is unavailable, never read-and-empty".
- **F3 — per-card isolation covered.** The C1 families are one statement per family now, so their isolation is family-level (tested); the per-card isolation that remains — the T08 attention reader — is tested explicitly: one unreadable needs-attention card loses its trigger, the other keeps it.
- **F4 — attention keeps its own bound.** `attentionFactsOf` is now called with the **whole** task list, not the fact-bound cut; a needs-attention card past position 200 keeps its trigger and `resolveAttention` capability (it carries no provenance because the per-card fact families were not read for it). Regression added; mutation F4 above killed.
- **F5 — evidence read scoped to workspace too.** `BoardEvidenceRequest`/`BoardEvidenceBody`/route now require `workspaceId`; the reader refuses an artifact whose stored workspace differs; `BoardCard.workspaceId` (additive, from the task) lets the inspector pass it; `createEvidenceBodies.load(taskId, workspaceId, artifactId)` puts it in the URL. Tests: foreign-workspace artifact refused; route requires/validates the parameter; web test asserts the URL. Mutation F5 above killed.
- **F6 — session bound test non-vacuous.** Three open bindings with a bound of two: asserts length 2 and the two newest survive.
- **F7 — distinct attempt labels.** Three inspector rows no longer all say "Attempt"/"Попытка": `details.activeAttempt`, `details.attemptId`, `details.attemptStatus` (en+ru); the unused `details.attempt`/`details.attemptLive` keys were removed.
- **F8 — dead locale keys rendered.** The `evidence.kind.*` display-class words are rendered in the evidence list beside the raw package role, so the 15×2 keys are read; the web test asserts both the display word and the raw role are visible.
- **F9 — report count fixed.** The anchor count was 14 at round 2 (not 15); round-3 fix N4 added the 15th anchor (`data-mw-evidence-class`), so C5's current count is 15.

## 7. Review fixes (round 3 — delta verification MINOR/NIT deltas)

Delta verification of round 2 returned **FIXES VERIFIED** (all F1–F9 + coordination confirmed; no BLOCKER/MAJOR introduced) with six remaining MINOR/NIT deltas, all fixed in the tree, no commit:

- **N1 (MINOR) — evidence cannot claim a review read that did not happen.** `readMany` now keeps `claims: LatestClaims | undefined`; the evidence family receives `undefined` when the review family failed and throws, so its provenance is `unavailable` instead of `'review-queue'` ("read and empty"). Same honesty rule as F2. Test added; mutation N1 (empty map substituted for `undefined`) made it red with `+ 'review-queue' - 'unavailable'`, then restored.
- **N2 (MINOR) — an unreadable first decision row is not replaced.** `latestDecisionsForTasks` records a per-task `seen` set before parsing, so the highest-priority row is the answer even when it is unreadable; it never falls back to an older readable row the single-task read refuses. Real-schema test (unreadable pending + readable older answered for one task): batch has no entry, `latestDecision` returns `undefined` — parity proven.
- **N3 (NIT) — JSDoc corrected + boundary recorded.** `attemptsForTasks` JSDoc no longer claims an `attempt_task` index that does not exist: the `attempt` table's only index is the partial unique `attempt_task_live_lease`, so this `task_id IN (…)` read scans `attempt` and orders through a temp B-tree. That is acceptable for the bounded 200-id batch; a general `attempt(task_id, …)` index is a schema/allocator (T11) decision, recorded in ГРАНИЦЫ below.
- **N4 (NIT) — the F8 test could not fail.** The evidence display class now carries a `data-mw-evidence-class` machine-word anchor; the test pins the class anchors (`['diff','gate']`) and their exact localised text instead of the vacuous `/gate/` regex (which also matched the raw `gate-result` label). Mutation N4 (class span removed) made the test red with `+ [] - ['diff', …]`, then restored. This adds the 15th new `data-mw-*` anchor (F9's count is 15 after this fix).
- **N5 (NIT) — the "latest review" rule is stated as implemented.** Both docs now say "greatest `updated_at` — last touched, not last requested": an escalation on an older claim moves its `updated_at` and can beat a newer *requested* review. The test gained a case where the two orders diverge (older request, later touch wins), and the real-schema test pins the same rule over real SQL.
- **N6 (NIT) — the real-schema test covers all five statements.** It now seeds review-claim rows (with a fingerprint-valid evidence package and an approval), decision rows, and asserts the batched reads equal the single-task reads (`queueOf`/`evidenceOf`/`approvalOf`/`latestDecision`) — attempts and integration were already covered.

Round-3 gate (same lock discipline, external TEMP): `corepack pnpm run typecheck` exit 0; `corepack pnpm run build` exit 0; `node scripts/run-tests.mjs tests/board-facts.test.mjs tests/board-session-link.test.mjs tests/web-board.test.mjs` exit 0 — **71/71 pass** (`.tmp/t10/n-tests-final.log`). Mutation controls N1/N4: filtered package builds exit 0, both targeted suites exit 1 on the exact new assertions, restored and re-gated green (`.tmp/t10/n-mut-*.log`). No wide re-runs were done, per the Lead's instruction.

## 8. ГРАНИЦЫ (explicit boundaries)

- **Evidence bodies are loaded by the store's `find`, which loads the row's bytes**: the byte bound refuses before the body leaves the reader, but it does not prevent SQLite from materialising an oversized row. A metadata-only read would need a new store API (out of this card's scope). The route is fenced, scoped to task **and workspace**, kind-allowlisted and bounded as designed.
- **Batched reads are additive store methods over existing DDL/indexes, not new indexes or migrations.** Each C1 family is one `task_id IN (…)`/`review_id IN (…)` statement (or the base's one all-open-bindings read) executed by the owning store, bounded by the 200-card batch; no per-card loop remains. A true single-query-per-family *projection* API is plan 24 §T11 work ("list/getMany only when the N+1 problem is proven") and was not attempted.
- **`attemptsForTasks` scans the `attempt` table (N3).** The table has no general task index (only the partial unique `attempt_task_live_lease` over live rows), so the batched attempt read scans and temp-B-tree-orders for the bounded 200-id batch. A general `attempt(task_id, …)` index is a schema/allocator (T11) decision; the scan is accepted for the once-per-snapshot bounded batch.
- **Per-card isolation changed shape with the batch.** For the C1 families the failure mode is family-level: one unreadable source costs that family's fields for the whole batch (tested). The per-card isolation that still exists — the T08 attention reader's per-needs-attention-card read — is tested explicitly (F3). A single malformed row inside a batched statement fails its whole family rather than only its card; that is the cost of the true batch and is reported by `provenance: unavailable`.
- **Evidence refs are the latest review package's refs only.** A task-keyed artifact index does not exist (`artifacts` is indexed by workspace only); adding one is T11 work. A card without a review has no evidence row, which is honest (there is no durable package to name).
- **`available: true` on an evidence summary means "a durable review package names it"** (the evidence store is append-only); the on-demand body read re-verifies the hash and can still refuse — it is not a promise that the body fits the byte bound.
- **Session links cover worker attempts only.** Reviewer sessions are bound through the review-run book, not `runtime_binding`; a task-keyed role is not stored in the binding, so `roleId` is omitted rather than guessed.
- **`activeReason: 'liveness-unknown'` is an additive fourth value** beyond the plan's three reasons: an absent/unknown liveness port must not be reported as `session-gone`, and `active` must not be true without proof.
- **Navigation requires the Host services.** The chip reads `uiWorkspace`/`sessions`/`workspaces` through optional `ctx.get`; without them the plugin mounts and the chip is disabled as `unverified`. No deep link/URL was introduced (the plan forbids one in this slice).
- **Facts are bounded at 200 cards; attention keeps its own independent bound.** Cards past the fact bound carry no MyWork per-card facts (lane/state still render); a `needs-attention` card past the bound keeps its attention trigger and resolve capability because the attention reader's bound (`ATTENTION_FACTS_MAX_TASKS`) is applied to the whole needs-attention subset (F4). Neither bound is a paging mechanism.
- **The evidence read is scoped to task AND workspace** (F5): the evidence store is shared per DSH home, so a task id alone is not a scope. The client passes `card.workspaceId` (an additive card field from the task); a snapshot from an older server without it shows the evidence refs but offers no load button.
- **Integration fact `state` is the ledger's own machine word**, not a re-declared closed union in contracts (the ledger owns that vocabulary).
- **T09 kinds**: the display mapping handles `design-doc`/`manual-receipt`/`command-receipt`/`web-citation` by name (document/receipt/citation classes) and maps any unknown kind to `other`; the evidence route allowlist names those four as readable text kinds. No T09 contract value is reinterpreted.
- **`app.attentionFacts` surface was replaced by `app.boardFacts`** (one facts source, per design decision 6). `attentionFactsOf` remains as the attention adapter the reader consumes and is still exported for its tests.
- **No recovery verbs, no redaction engine, no second inspector, no second facts source, no commit/push.**

## 9. Status

`READY_FOR_REVIEW` (round-1 review FAIL → F1–F6 + NITs F7–F9 fixed; round-2 delta verification FIXES VERIFIED → round-3 N1–N6 deltas fixed in the tree; targeted gate 71/71 green; awaiting final delta verification).
