# T05-C tails — implementation evidence (slice A1–A5)

**Task:** shared task `task-1`, slice A of `.work/plan-v0.3/26-STAGE5-TAILS-2026-11-06.md`
(monetary accounting, doctor, provider-retry envelope, scoped ledger projection, regressions).
**Author:** `impl-budget` (execute mode; no acceptance verdict is issued here).
**Branch / base:** `stage5/board-surface`, base `974009b91b85fb3277a4961a611fa02ca34f0c0a`
(working tree also carries the concurrent T09 `impl-worktypes` and T10 `impl-surface` slices;
this report covers only T05-C tails).
**Status:** `READY_FOR_REVIEW`; independent review `PASS WITH FINDINGS` → **FIXES VERIFIED** by the
independent delta verification, and its delta-round test gaps (N1–N3) are closed — see §10 and §11.
No commit, no push, no branch, no worktree.

---

## 1. Baseline and dependency check

Baseline was frozen before any edit: `git rev-parse HEAD` = `974009b…`, branch
`stage5/board-surface`; the only pre-existing tree changes were the untracked plan/evidence
documents and the siblings' in-flight slices.

Dependency: slice A depends on the accepted T05-C request book (present in base, `model_request`
+ `model_request-events` migrations, guard mounted in `apply`) and on the §30 pricing core
(`modelCallCost` / `modelRateOf` in `packages/core/src/budget.ts`, already present and tested in
`tests/budget.test.mjs:99-120`). Verified by source read, not by the plan text.

**Baseline gate (before the first edit):**

```
node .tmp/gate-lock.mjs acquire --owner impl-budget --timeout 1200
corepack pnpm run build                                   # BUILD_EXIT=0
node scripts/run-tests.mjs tests/model-request.test.mjs tests/app-store.test.mjs \
  tests/instance-migration.test.mjs tests/budget.test.mjs tests/budget-meter.test.mjs \
  tests/review-run.test.mjs                               # TESTS_EXIT=0 — 72 tests, 72 pass, 0 fail
node .tmp/gate-lock.mjs release --owner impl-budget
```

Environment: pwsh, Node 24.22.1, pnpm 12.4.2, external short `TEMP`
(`C:\Users\Dmitry\AppData\Local\Temp`) set for every test batch; every build/test batch under the
cross-agent gate lock.

## 2. What was done

### A1 — Monetary accounting

- New **allocator-tail additive migration** `model-request-pricing`
  (`MODEL_REQUEST_PRICING_SCHEMA_NAME/ALLOCATION_KEY`, `createModelRequestPricingMigration`) in
  `model-request.ts:109,112,233`; registered **last** in `ALLOCATED_MIGRATIONS`
  (`app.ts:527-529`, after `decision-delivery`). It only `ALTER TABLE model_request ADD COLUMN`:
  `route TEXT`, `retry_envelope INTEGER NOT NULL DEFAULT 0`, `reserved_cost REAL`,
  `cost REAL`, `cost_unknown INTEGER NOT NULL DEFAULT 0`. The two frozen DDL literals are untouched.
- Price of a settled request = stored `input_tokens`/`output_tokens` × the route's `ModelRate`,
  through the existing core `modelCallCost` (`priceTokens`, `model-request.ts:517`), computed
  **once per report and persisted** in `model_request.cost` (`settle` UPDATE). Review fix F1:
  each report is priced as its **own delta** at the rate/route in force when it arrives and the
  price is accumulated — never recomputed from the row's cumulative tokens — so a later report
  (second call of the step, or replay after a restart) cannot reprice already-priced tokens after
  a rate-table change or a different route. Review fix F5: the row's `route` is updated by **any**
  report that names one — a priced report, or an unpriced one whose price is then unknown; the
  write is not restricted to priced reports. An observed `request/context` route wins over the
  advisory admission route, and doctor rate coverage reads that column (so an unpriced report
  names the route that could not be priced, and the row's `cost_unknown` keeps it unverifiable).
- No route / no rate ⇒ `unknownAmount(reason)`; `model_request.cost` stays `NULL` with
  `cost_unknown = 1`, and the flag is **sticky** (`MAX`) — a later priced report never heals an
  unpriced settlement, and a row that already recorded tokens but no price (settled before this
  book priced anything) is marked unknown instead of letting a new delta make the old tokens look
  absent. The cost ledger dimension is summed from these rows (`costChargeOf`,
  `model-request.ts:445`); an unknown price makes the total unknown, so a declared money limit
  refuses as `limit-unverifiable` — never as zero spend.
- The pre-step also charges a **cost reservation** so a declared money limit is checkable: the
  un-split step estimate is priced at the **higher** of the route's two published rates
  (`costBoundOf`, `model-request.ts:500`) — an upper bound of a published price, replaced by the
  exact split at settle. Route at pre-step comes from the platform agent options (advisory);
  the settle price uses the durable `request/context` route the mount tracks, falling back to the
  route recorded on the row.
- Config: validated `modelRates?: ModelRateTable` in the controller row config
  (`index.ts:1077`, closed shape, key must equal `provider/model`, rates non-negative finite;
  malformed values throw a `TypeError` at mount). Cache read/write tokens are stored but **not
  priced** in this slice (boundary §7). `reasoningTokens` remains part of output as reported.
- Pre-upgrade rows settled before this migration have no price and stay cost-unknown: they are
  never repriced from a later rate table (no history rewrite); a money limit over such a book
  refuses fail-closed.

### A2 — Doctor

- `ModelRequestLedger.diagnostics(): readonly DiagnosticReport[]` (`model-request.ts:355,1077`)
  in the canonical `contracts/taskgraph.ts` shape, returning six checks in order:
  `model-request.book` (open/closed/unreadable + counts by state),
  `model-request.meter` (live availability probe),
  `model-request.usage` (`usage_unknown` count),
  `model-request.retries` (retried provider calls charged at estimates),
  `model-request.sessions` (tracked sessions),
  `model-request.rates` (configured rates, requests on an unpriced route, requests with no
  recorded route — via the persisted `route` column, which names the route the latest priced
  report used; review fix F5).
- Closed book ⇒ `unknown: the model-request book is closed` (a `warning`, never `0 requests`);
  unreadable book ⇒ `error` with `unknown: … could not be read`; unreadable counts are omitted,
  not reported as zero. It takes no write lock and writes nothing (test asserts the row count is
  unchanged).
- Reached from the **published controller service**: `MyWorkControllerService.modelRequestDiagnostics()`
  + `attachModelRequestDiagnostics()` (`index.ts:1637,1650`), attached by `apply`
  (`index.ts:1268`) to the very ledger it composes. No new HTTP route, no contracts change
  (`ControllerInfo` untouched) — T17 owns doctor aggregation/CLI. The mounted-row test
  (`tests/model-request.test.mjs`, "the mounted row attaches its own doctor…") mounts the
  exported plugin on a real Cordis context, reads the doctor from `ctx.get('myworkController')`,
  and proves the meter probe follows `ctx.get('tokenMeter')` **live**: warning on a bare
  context, `ok` after a `tokenMeter` service is provided post-mount (`tokenMeterAvailable`,
  `index.ts:1569`, asks per reading).

### A3 — Provider-retry envelope

- Validated `providerRetryEnvelope?: number` row config (`index.ts:1127`; non-negative safe
  integer, absent ⇒ `0`; malformed throws at mount). Threaded to the ledger as
  `retryEnvelope: providerRetryEnvelope` (`index.ts:1251`).
- Pre-step reserves `(1 + envelope) × ceil(estimate)` tokens (see `preStep` in
  `model-request.ts`) and the corresponding upper-bound cost; the row stores the per-call
  `reserved_tokens`, the `retry_envelope` it was admitted against (so a restart re-reads the
  admitted envelope from the row), and `reserved_cost` per call. Durable, no in-memory counter.
- While nothing is settled the row charges the whole envelope; at settle the reported usage
  replaces the reservation and the unused envelope is released; each retried call
  (`assistant/attempt`) stays charged at the per-call estimate. Without config the historical
  one-call behaviour is byte-for-byte unchanged (existing tests unchanged and green).
- A provider restart/retry beyond the declared envelope is never free: the excess retries are
  still charged through `assistant/attempt`.

### A4 — Scoped ledger projection

- After **settle and retried, in the same transaction**, `projectWorkspaceDay`
  (`model-request.ts:577`) re-derives the workspace's current UTC day from `model_request` rows
  and writes it into the declared `team_workspace.ledgers` document (`workspaceFromRow` validates
  the row first). `workspace-day` scope only; other scopes in the document are preserved; the
  declaration revision/table is not touched (projection writes only the workspace row's
  `ledgers` column).
- Shape is the closed `BudgetLedger` document, so the existing scheduler source
  (`createTeamStateStore().workspaces()`) and `budgetVerdict` read it unchanged. Test
  "a settle projects the workspace-day ledger…" feeds the projected document to
  `core.decideBudgetAdmission` with the workspace's declared `budget`: admitted at
  used+cost ≤ ceiling, `limit-exceeded` when the new charge crosses it. Review fix F4: the test
  also asserts the **real scheduler request shape** (`budgetVerdict` sends `attempt`/`review-loop`
  with no measured cost charge) — there a declared money limit still refuses
  `limit-unverifiable` while reading `used = 350`: the projection makes spend **visible** to the
  gate, it does not by itself let candidate work through.
- Pure derivation: a fresh ledger instance (restart) settling another step recomputes the day
  from all rows — no double count, no lost count. A workspace row the projection cannot parse is
  left untouched (never rewritten); a projection failure cannot roll back the recorded usage
  (the rows remain the source of truth and the next settle re-derives).
- Task-scope candidate projection is an explicit boundary of this slice: no second counter.

### A5 — Regressions, pins, negative controls

- `tests/model-request.test.mjs`: +15 (35 total; 20 on base), see §5 and §10; pins updated:
  `schema.slice(-9)` now ends `decision-delivery, model-request-pricing`, and
  `createModelRequestPricingMigration(0/-1)` throws.
- `tests/app-store.test.mjs`: allocated-key list 22 → 23, `model-request-pricing` appended,
  `slice(-22)` → `slice(-23)`.
- `tests/instance-migration.test.mjs`: withheld set 18 → 19 (+`MODEL_REQUEST_PRICING_SCHEMA_NAME`),
  `full.length - 19`, comment updated.
- `tests/review-run.test.mjs` (Lead-authorized scope extension): its `openBook()` now allocates and
  includes the `model-request-pricing` migration, so its existing `preStep` call exercises the
  migrated table. Checked every other openBook/allocation site that lists the model-request keys
  (`grep`: only `model-request.test.mjs`, `review-run.test.mjs`, `app-store.test.mjs`,
  `instance-migration.test.mjs`) — no silent index shift.
- Files **not** needing change: `packages/controller/src/budget-meter.ts` (pricing bridge already
  existed and tested), `packages/core/src/budget.ts`, `packages/contracts/src/budget.ts`
  (all pricing primitives already existed on base).

## 3. Changed files (this slice only)

| File | Change |
|---|---|
| `packages/controller/src/model-request.ts` | pricing migration; cost charge + persisted price; retry-envelope reservation/charge; workspace-day projection; `diagnostics()`; route tracking in the host mount |
| `packages/controller/src/index.ts` | `Config.modelRates`/`providerRetryEnvelope` + `modelRatesOf`/`providerRetryEnvelopeOf`; `tokenMeterAvailable`; ledger wiring; `MyWorkControllerService.attachModelRequestDiagnostics`/`modelRequestDiagnostics`; new exports. **Shared hot file — also carries T10 hunks; review the combined diff.** |
| `packages/controller/src/app.ts` | import + allocator-tail entry for `model-request-pricing`. **Shared hot file — also carries sibling hunks.** |
| `tests/model-request.test.mjs` | +18 tests (38 total); openBook includes team-state + pricing migrations; helpers |
| `tests/app-store.test.mjs` | allocation pin 22 → 23 |
| `tests/instance-migration.test.mjs` | withheld set 18 → 19 |
| `tests/review-run.test.mjs` | openBook includes pricing migration (Lead-authorized scope extension) |
| `.work/plan-v0.3/evidence/stage5-tails-2026-11-06/t05c-tails-implementation.md` | this report |

No changes to packages/core, packages/contracts, budget-meter, plan docs 24/25/26, README, §1.1,
other evidence files, or the task board.

## 4. Exact commands and exit codes

All build/test commands run under the cross-agent lock with the short external TEMP.

| # | Command | Exit | Observation |
|---|---|---|---|
| 1 | `corepack pnpm run build` (baseline) | 0 | baseline compiled |
| 2 | `node scripts/run-tests.mjs tests/model-request.test.mjs tests/app-store.test.mjs tests/instance-migration.test.mjs tests/budget.test.mjs tests/budget-meter.test.mjs tests/review-run.test.mjs` | 0 | 72 tests, 72 pass |
| 3 | same on new RED tests, before implementation: `node scripts/run-tests.mjs tests/model-request.test.mjs` | 1 | RED for the right reason: `TypeError: closedBook.diagnostics is not a function`; `MigrationAllocatorError: a migration request needs a stable, non-empty key` (new `MODEL_REQUEST_PRICING_ALLOCATION_KEY` missing from the base build), i.e. the new API did not exist yet |
| 4 | `corepack pnpm run build` (after implementation) | 0 | type graph + bundles clean |
| 5 | `node scripts/run-tests.mjs tests/model-request.test.mjs` | 0 | **32 tests, 32 pass, 0 fail** |
| 6 | impacted batch #1: `… tests/app-store.test.mjs tests/instance-migration.test.mjs tests/budget.test.mjs tests/budget-meter.test.mjs tests/review-run.test.mjs tests/controller-lifecycle.test.mjs tests/board-mount.test.mjs tests/scheduler-arming-catalog.test.mjs tests/allocator-recovery.test.mjs` | 1 | 77 tests, 75 pass, 2 fail — **cross-slice red**: `tests/board-mount.test.mjs:137/:152` pinned the board route set/count, while T10 added `evidence`; owned by T10 (Lead routed it), not part of this slice |
| 7 | negative controls (below), 7 monsters on the built artifact | 1 each | each expected test red; artifact restored byte-identical |
| 8 | `corepack pnpm run build` (final) | 0 | rebuilt after restore |
| 9 | final gate: `node scripts/run-tests.mjs tests/model-request.test.mjs tests/app-store.test.mjs tests/instance-migration.test.mjs tests/budget.test.mjs tests/budget-meter.test.mjs tests/review-run.test.mjs tests/controller-lifecycle.test.mjs tests/scheduler-arming-catalog.test.mjs tests/allocator-recovery.test.mjs` | 0 | **102 tests, 102 pass, 0 fail** |
| 10 | `node scripts/run-tests.mjs tests/board-mount.test.mjs` (re-check after T10 fix) | 0 | 7 tests, 7 pass — cross-slice red is gone at this moment, owned by T10 |
| 11 | extra controller-row regression: `node scripts/run-tests.mjs tests/apply-attempt-seams.test.mjs tests/app-subsystems.test.mjs tests/config-layers.test.mjs tests/events.test.mjs tests/scheduler-events.test.mjs` | 0 | 27 tests, 27 pass, 0 fail — the row mount / config / events surfaces around the touched files stay green |
| 12 | **review fixes** `corepack pnpm run build` | 0 | delta-pricing / route-naming / sticky-cost / validator-dedupe applied; first run exposed a `undefined` SQLite binding in the new cost accumulation (fixed: `?? null`) |
| 13 | `node scripts/run-tests.mjs tests/model-request.test.mjs` (after fix) | 0 | **35 tests, 35 pass, 0 fail** |
| 14 | review negative controls MC/MD/ME/MF on the built artifact (§6) | 1 each | each expected test red; artifact restored byte-identical (`97DE6BFF…`) |
| 15 | `corepack pnpm run build` (post-restore) | 0 | hand-off build; `HANDOFF_CONTROLLER_LIB_SHA256=A6337CFD63A30110B70B8B2C9283AEE329C5DCC3943FC3965F20B035FB8E7996` |
| 16 | final gate (same 9-file command as #9) | 0 | **105 tests, 105 pass, 0 fail** — model-request 35 + the earlier 70 |
| 17 | `node scripts/run-tests.mjs tests/board-mount.test.mjs` (re-check) | 0 | 7 tests, 7 pass — cross-slice route pin owned by T10, green at hand-off; hand-off SHA re-read unchanged |
| 18 | **delta round N1–N3** `corepack pnpm run build` | 0 | three fail-closed regression tests added (legacy-row guard, restart route fallback, mount route tracking) |
| 19 | `node scripts/run-tests.mjs tests/model-request.test.mjs` | 0 | **38 tests, 38 pass, 0 fail** |
| 20 | delta negative controls MG/MI/MK on the built artifact (§6b) | 1 each | each expected new test red; artifact restored byte-identical (`78E3E907…`) |
| 21 | post-restore `corepack pnpm run build` + `node scripts/run-tests.mjs tests/model-request.test.mjs` | 0 / 0 | hand-off gate: **38/38 pass**; `HANDOFF_CONTROLLER_LIB_SHA256=78E3E9070B92A06CBACE4CBCB429E514EBBFB9CC66C5A83BF1ECDEA856A1FA21` |

Not run by the author: `pnpm run check` (the plan runs it separately on the final accepted tree;
the shared tree also contains the siblings' in-flight slices). No commit was made.

## 5. Behavioural evidence (`tests/model-request.test.mjs`, 38/38 green)

- `the row config validates modelRates and providerRetryEnvelope, refusing malformed values` —
  key/entry mismatch, negative rate, unknown field, blank provider, array/null table, string/
  negative/fractional envelope all refuse with `TypeError`.
- `a priced route reserves an upper-bound cost, and the reported split replaces it at settle` —
  estimate 100 → reserved cost 300 (max rate 3); settle 100/50 → persisted cost 350
  (100×2 + 50×3); next step decided on 650 used; over-ceiling step refuses `maxCostPerTask`,
  `limit-exceeded`, `used = 650`.
- `a route without a rate is unknown cost, and a declared money limit refuses it as unverifiable`
  — no rate ⇒ pre-step reject `limit-unverifiable` with unknown `requested` and no reservation
  row; un-priced settle stores `cost=NULL, cost_unknown=1`; the next priced step still refuses
  with `limit-unverifiable` and `used` unknown reason
  `no rate is configured for route "opencode-go/deepseek-v4.1-flash"`. Review fix F2: the
  declared-table-misses-the-route case is covered too (`{'a/one'}` table, step on `b/two` ⇒
  `limit-unverifiable`, `requested.kind='unknown'`, 0 rows; then settle ⇒ `cost NULL,
  cost_unknown=1`). Mutation C goes red on this test.
- `a replayed usage report prices the row once, and a later call of the step adds to the priced
  total` — duplicate seq does not re-price (cost 350, input 100); later call seq 11 adds tokens,
  its delta is priced and accumulated (370).
- `a later report is priced as its own delta: a rate change cannot reprice tokens already priced`
  (review fix F1a) — first settle 350 at the old rate; after the deployment raises the route's
  rates, a second report of 10 input tokens adds 10 × new rate = 100 → cost 450, never the
  cumulative reprice (1 600).
- `a settle route different from the admission route is priced on its own report and named on the
  row` (review fix F1b/F5) — admission route `a/one`, actual `request/context` route `b/two`;
  settle prices 100/50 on `b/two` = 1 500 and `row.route='b/two'`; a later report after a restart
  adds its own delta (5×2+5×3 = 25 → 1 525, not a cumulative drop to 375) and names `a/one` as
  the route the latest priced report used.
- `an unpriced settlement stays unknown when a later report could be priced: cost_unknown is
  sticky` (review fix F3) — first settle unpriced (`cost NULL, cost_unknown 1`); a later report
  under a rate table that now covers the route adds no healing: flag stays 1, the money limit
  still refuses `limit-unverifiable` with `used` unknown. Mutation D goes red here.
- `a row settled before this book priced anything stays unknown when a later report is priced`
  (delta-round N1) — a pre-pricing-migration-shaped row (tokens recorded, `cost NULL`,
  `cost_unknown 0`) receiving a priced report keeps `cost_unknown=1` and the money limit refuses
  `limit-unverifiable`. Mutation MG goes red here.
- `a settle without an in-memory route falls back to the route recorded on the row` (delta-round
  N2) — after a restart (no `request/context` hint in memory) a second report of the same row
  still accumulates on the row's recorded route: cost 350 → 370, `cost_unknown` stays 0. Mutation
  MI goes red here.
- `the mount prices a settlement on its request/context route, and only that event sets the route`
  (delta-round N3) — a mounted guard tracks `request/context` (`b/two`), ignores a foreign event
  carrying `provider/model` (`x/y`), and prices the settlements as `b/two` (1 500 / 200), so a
  foreign event cannot redirect the price. Mutation MK goes red here.
- `a declared provider retry envelope reserves every call before the first provider call, and
  settle releases the rest` — row keeps `reserved_tokens=100`, `retry_envelope=2`; unsettled
  charge is 300; settle replaces with usage + one retried call at estimate (150); the released
  envelope lets the next steps in up to the ceiling; a fresh ledger over the same book re-reads
  the admitted envelope (restart-safe).
- `the doctor reports the book, meter, usage, retries, sessions and rate coverage without
  writing` — exact six checks, canonical shape, open/closed counts
  (`open; requests: 3 (settled: 1, reserved: 2)`), usage warning, retry warning, sessions count,
  rate coverage (`rates configured: 1; … requests without a recorded route: 1`), no rate table ⇒
  `rates configured: 0; requests on an unpriced route: 2`, absent meter probe ⇒ warning, and the
  book row count is unchanged after the reading.
- `the doctor reports an unavailable book as unknown, never as zero` — closed book warning
  (`unknown: the model-request book is closed`, no `0 request`), closed store error
  (`unknown: … could not be read`), count checks omitted instead of zeroed.
- `the doctor is reachable from the published controller service, not only from inside apply()`
  — exported `MyWorkControllerService`, attach + read outside the row; `info()` still works.
- `the mounted row attaches its own doctor to the published service, with an honest meter probe`
  — full plugin mount on a bare Cordis context; `modelRequestDiagnostics()` from
  `ctx.get('myworkController')`; meter warning without `tokenMeter`, `ok` after the service is
  provided post-mount (live probe).
- `a settle projects the workspace-day ledger into the declared workspace, where budgetVerdict
  reads it` — reservation alone does not project; settle projects
  `{scope:'workspace-day', tokens:150, cost:350}`; read back through
  `createTeamStateStore().workspaces()`; `core.decideBudgetAdmission` admits 350+649 and refuses
  350+651 `limit-exceeded` with `used=350`; a retried call re-derives 250 tokens / 650 cost.
- `the projection is a pure derivation: a restart recomputes it from the rows instead of
  doubling it` — second process settles another step; projection = 170 tokens / 400 cost
  (rows, not old projection + rows).
- `the projection replaces only its own workspace-day scope and never rewrites a row it cannot
  read` — a foreign `optimizer-day` entry survives, the stale workspace-day entry is replaced;
  a malformed `ledgers` document is left byte-identical while the settlement still commits.

## 6. Negative controls (mutation → observed red → restore → rebuild)

Method: back up the **built** `packages/controller/lib/index.js`, apply one surgical replacement,
run `node scripts/run-tests.mjs tests/model-request.test.mjs`, record the failing tests, restore
from the byte-identical backup and verify SHA-256. Script: `.tmp/t05c-negctl/run-mutations.ps1`
(gitignored); per-mutation logs `.tmp/t05c-negctl/MB*-tests.log`.
Baseline artifact SHA-256 `09408BA4C60C326995F69475C94F0D2FE93405F281FB4436D5FF48063AE49824`;
`FINAL_RESTORE_OK sha256=09408BA4…` (identical), then final rebuild (§4 #8).

| ID | Mutation (invariant) | Expected test went red | Also red (coupled) |
|---|---|---|---|
| MB1 | `rateOf` always `undefined` — A1: a priced route reaches the ledger | `a priced route reserves an upper-bound cost…` | replay pricing, all three projection tests (cost becomes unknown) |
| MB2 | `projectWorkspaceDay` returns immediately — A4: settle projects the workspace day | `a settle projects the workspace-day ledger…` | both other projection tests |
| MB3 | settled row keeps its reservation — usage must replace the reservation | `a step reserves its estimate… usage replaces the reservation` | retried charge, event-seq, envelope, projections |
| MB4 | closed-book doctor report faked as `open; requests: 0` — A2: unknown ≠ 0 | `the doctor reports an unavailable book as unknown, never as zero` | — |
| MB5 | `admittedTokens = amount` — A3: envelope reserves (1+N)×estimate | `a declared provider retry envelope reserves every call…` | — |
| MB6 | settle writes `cost = null` — A1: the settled price is persisted | `a priced route reserves an upper-bound cost…` | replay pricing, projections |
| MB7 | `tokenMeterAvailable` always `true` — A2: honest, live meter probe | `the mounted row attaches its own doctor… honest meter probe` | — |

All seven mutations were killed by exactly the intended behaviour test (each run also exited 1),
the artifact was restored byte-identically, and the final rebuilt gate is green (§4 #9).

### 6a. Review-fix negative controls (MC–MF, independent review C/D + F1 regressions)

Method as above; script `.tmp/t05c-negctl/run-review-mutations.ps1` (+ `.tmp/t05c-negctl/run-mc.ps1`
for MC after its anchor was made unique), logs `.tmp/t05c-negctl/M*-tests.log`. Artifact
SHA-256 at the review-fix build: `97DE6BFF530D2F0369AC9C173398987C8B727ED396C90B03FDCEBFB2F1D657EC`
(each mutation restored to this hash: `FINAL_RESTORE_OK`); the final gate ran on the post-restore
rebuild whose artifact was `A6337CFD63A30110B70B8B2C9283AEE329C5DCC3943FC3965F20B035FB8E7996`
and the board-mount re-check re-read the same hash. During report writing (2026-11-07T00:21+05:00)
a sibling rebuild had already moved the shared artifact to
`EF5806F2227D112BBEB0CE58AFA07C58EF9173B906594AD924CEBBF319FDCC4C`; this slice's own sources were
not edited after the gate — their SHA-256 at hand-off: `model-request.ts`
`BF489A09F63CD1D09079677466E82AD561C61BD2BD35028CC417D502686C2145`, `tests/model-request.test.mjs`
`E876D96434C4DC046375D0ECAEF0218AA27D40AC6DF006CD5EAF65CD7E314075` (`index.ts`/`app.ts` are
shared with the T09/T10 slices and may move). The Lead should rebuild and re-gate on the final
accepted tree.

| ID | Mutation (invariant) | Expected test went red | Also red (coupled) |
|---|---|---|---|
| MC (review C) | `priceTokens` returns `knownAmount(0)` for a missing rate — an unpriced route must be unknown, not zero | `a route without a rate is unknown cost…` | `an unpriced settlement stays unknown…` (sticky test) |
| MD (review D) | `cost_unknown = ?` instead of `MAX(cost_unknown, ?)` — the flag must be sticky | `an unpriced settlement stays unknown…` | — |
| ME (F1a) | price the row's **cumulative** tokens again instead of the report's delta — a rate change must not reprice | `a later report is priced as its own delta…` | replay pricing; settle-route test |
| MF (F1b) | overwrite `cost` with the current delta instead of accumulating — a later report must not drop recorded spend | `a settle route different from the admission route…` | replay pricing; delta test |

All four runs exited 1 on the intended test(s); the artifact was restored byte-identically
(`FINAL_RESTORE_OK sha256=97DE6BFF…`) and rebuilt before the hand-off gate (§4 #15–#17).

### 6b. Delta-round negative controls (MG/MI/MK — independent delta verification N1–N3)

Method as above; script `.tmp/t05c-negctl/run-delta-mutations.ps1`, logs `.tmp/t05c-negctl/M{G,I,K}-tests.log`.
Artifact SHA-256 at this round: `78E3E9070B92A06CBACE4CBCB429E514EBBFB9CC66C5A83BF1ECDEA856A1FA21`
(each mutation restored to it: `FINAL_RESTORE_OK`; final post-restore build re-took the same hash,
§4 #21).

| ID | Mutation (invariant) | Expected test went red | Also red (coupled) |
|---|---|---|---|
| MG (N1) | `unpricedBefore = false` — a pre-pricing-migration row with tokens but no price must stay `cost_unknown` | `a row settled before this book priced anything stays unknown when a later report is priced` | — |
| MI (N2) | `settledRoute = route` — a settle without an in-memory route must fall back to the row's recorded route | `a settle without an in-memory route falls back to the route recorded on the row` | — |
| MK (N3) | route read from **every** session event's data instead of only `request/context` — a foreign event must not redirect the price | `the mount prices a settlement on its request/context route, and only that event sets the route` | — |

All three runs exited 1 on exactly the new test; the artifact was restored byte-identically and
rebuilt before the delta-round hand-off gate (§4 #20–#21).

## 7. ГРАНИЦЫ (boundaries of this slice)

- Cache read/write tokens are recorded (`cache_read_tokens`, `cache_write_tokens`) but **not
  priced**; the price is input × input rate + output × output rate. `reasoningTokens` is part of
  output as the provider reports it. A later slice may price cache separately; it may not
  reinterpret existing stored prices.
- The pre-step cost reservation is a conservative **upper bound** (higher of the route's two
  rates on the un-split estimate); the exact price is settled from each report's own split. A
  route whose price is not declared is unknown, never free. Each settle **accumulates** the price
  of its own delta (review fix F1): a later report is priced at the route/rate in force when it
  arrives, so neither a rate-table change nor a different route can rewrite tokens already
  priced; the stored `route` is updated by any report that names one — priced or not — with an
  observed `request/context` route winning over the advisory admission route, and doctor rate
  coverage reads that column. An unpriced report is named on the row and marked `cost_unknown`,
  so it stays unverifiable. A row whose reports ran on several routes therefore names its latest
  named route only — mixed-route coverage is approximate by design (an unpriced early report
  still makes the row's cost `cost_unknown`, so the ledger stays unknown).
- The pre-step route is the platform agent's declared options (advisory, `agent/options`); the
  final price uses the durable `request/context` route observed by the mount, falling back to
  the row's recorded route. `agent/request` is **not** hooked: a refusal is only possible in
  `agent/pre-step`, so the finally resolved call config cannot veto or price the reservation.
- Rows settled before this migration keep no price and stay `cost_unknown` (fail-closed). They
  are not repriced from today's rates; a later report on such a row marks its cost unknown too
  (`unpricedBefore` in `settle`), because the earlier tokens cannot be priced without inventing a
  rate.
- Retry veto of the platform is impossible; `providerRetryEnvelope` is a conservative declared
  config. Retries beyond the declared envelope are still charged per `assistant/attempt` at the
  per-call estimate, never free.
- Projection: `workspace-day` scope only. Task-scope candidate projection is explicitly not part
  of this slice (it would be a second counter). Projection never bumps a declaration revision and
  never rewrites a workspace row it cannot read.
- Doctor: `ModelRequestLedger.diagnostics()` + `MyWorkControllerService.modelRequestDiagnostics()`
  only. No HTTP route, no `ControllerInfo`/contract change, no CLI/aggregation — T17. The doctor
  has **no `cost_unknown` count** (only the token `usage_unknown` count and the rate coverage):
  counting unpriced settled rows is a T17-optional extension, recorded here as a boundary, not
  claimed.
- `providerDailyBudget` / `optimizer-day` ledgers remain unmeasured for the pre-step (unchanged,
  `scope-not-measured`).
- No public enum or operation-code changes; no contracts change at all in this slice.

## 8. Shared-file hunks for the Lead to review

- `packages/controller/src/index.ts` (also carries T10 hunks): model-request export block
  (`:457-458`), `Config` tail + `modelRatesOf`/`providerRetryEnvelopeOf` (`:1021-1120`; review fix
  F8: `modelRatesOf` now delegates to the exported `readModelRates` beside the ledger instead of
  duplicating the validator), `apply` config read + ledger deps + service attach (`:1218-1268`),
  `tokenMeterAvailable` (`:1569`), service fields + `attachModelRequestDiagnostics`/
  `modelRequestDiagnostics` (`:1637-1664`), contracts import types.
- `packages/controller/src/app.ts` (also carries sibling hunks): model-request import block
  (`:249-254`), allocator tail entry (`:527-529`).
- `tests/review-run.test.mjs`: `openBook` allocation/migration lists (two hunks) — scope extension
  granted by the Lead, recorded here.
- `tests/app-store.test.mjs`, `tests/instance-migration.test.mjs`: pin updates as listed in §2/A5
  (review fix F7: instance-migration prose count corrected to "Nineteen").
- `tests/model-request.test.mjs`: `scratchDshHome('model-request')` at module top (needed because
  one test mounts the real row; the scratch guard fails before any live profile is reached);
  review-fix regressions F1a/F1b/F2/F3/F4 in §5, delta-round N1/N2/N3 in §5/§11.

## 9. Open questions / known risks

1. The `request/context`-based settle price depends on the platform emitting that event before the
   assistant message (verified against the pinned platform checkout
   `C:\Reposit\deepseek-harness\dsh-0.2.1-rc.5`, `core/session/src/types.ts:397-403`); a session
   whose route never appears settles cost-unknown (fail-closed), not zero. The mount reads only
   that event type for route tracking (review fix F9).
2. Allocator-tail placement keeps every already-numbered database stable, but it means
   `model-request-pricing` sorts after `decision-delivery` while being logically a T05-C book —
   accepted per the plan (“аддитивная миграция в хвосте аллокатора”).
3. The doctor's rate-coverage check reports the **current** config against the recorded routes; it
   cannot say what rate a historical settlement used (the stored price is the evidence), and a
   mixed-route row is covered through its latest priced route only.
4. Full `pnpm run check` is deliberately left to the final accepted tree (siblings' slices are
   in flight in the same working tree); reviewer may want to run it after they finish.
5. Artifact-provenance note (review fix F10): the negative-control hashes above are of the
   **built controller artifact at that run**; the shared tree keeps receiving sibling slices, so
   each round re-took its hand-off hash: review round `A6337C…` (later moved to `EF5806F2…` by a
   sibling rebuild) and delta round `78E3E9070B92A06CBACE4CBCB429E514EBBFB9CC66C5A83BF1ECDEA856A1FA21`
   (§11, with this slice's own source hashes at `2026-11-07T01:21+05:00`). A hash mismatch later
   means the tree moved, not that this slice's sources changed. The Lead should rebuild and
   re-gate on the final accepted tree.

## 10. Review fixes (independent T05-C review: PASS WITH FINDINGS)

Source of the findings: the Lead-forwarded independent review (verdict `PASS WITH FINDINGS`) with
two new surviving mutations (C/D) and two reachable repricing probes. All findings were applied in
the tree (no commit); the suite grew from 32 to **35 tests**, the final gate is §4 #16. The
independent delta verification then returned **FIXES VERIFIED** and its delta-round gaps N1–N6 are
closed in §11 (suite **38 tests**; gate §4 #21).

| # | Severity | Finding | Fix applied | Proof |
|---|---|---|---|---|
| F1 | MAJOR | `settle` repriced the row from **cumulative** tokens with the current rate/route and overwrote `cost`: (a) a second report after a `modelRates` change repriced already-priced tokens (350 → 740 durable 390); (b) admission route vs settle route mismatch: `route = COALESCE(route, ?)` kept the admission route while the price used the settle route, and a later report after restart reprice-dropped recorded spend (1 500 → 370) | `settle` now prices **each report's own delta** at that report's route/rate and **accumulates** (`cost = COALESCE(cost,0) + deltaInput×r_in + deltaOutput×r_out`), `cost_unknown` stays sticky (`MAX`), legacy rows with tokens but no price are marked unknown instead of being silently underpriced | new regressions `a later report is priced as its own delta…` and `a settle route different from the admission route…`; mutations ME/MF (§6a) red |
| F2 | MINOR | the unpriced-route test only covered a ledger with **no** `modelRates`; the "declared table lacks this route" case was untested | added `{'a/one'}` table vs `b/two` step: `limit-unverifiable`, `requested.kind='unknown'`, 0 rows; settle ⇒ `cost NULL, cost_unknown=1` | mutation C (§6a) red on `a route without a rate is unknown cost…` |
| F3 | MINOR | no test that a second settle after an unpriced first settle (new seq, table now covers the route) keeps `cost_unknown=1` | added `an unpriced settlement stays unknown when a later report could be priced: cost_unknown is sticky` | mutation D (§6a) red exactly on it |
| F4 | MINOR | the projection test fed a synthetic `model-call` charge; the real `budgetVerdict` sends `attempt`/`review-loop` with no measured cost, so a declared money limit still refuses `limit-unverifiable` — the "scheduler sees the spend" claim was overstated | test now also asserts the real scheduler request shape (`{kind:'attempt'}` ⇒ `limit-unverifiable`, `used=350`); the precision claim lives in §2/A4 (projection makes spend **visible**, not admitted) | test `a settle projects the workspace-day ledger…` (§5) |
| F5 | MINOR | stored `route` was the admission route while the price used the settle route | the row's `route` is updated by **any** report naming a route (priced or unpriced); an observed `request/context` route wins over the advisory admission route; doctor rate coverage reads it; boundary for mixed-route rows / unpriced rows documented in §2/A1 and §7 | regression asserts `row.route` flips `b/two` → `a/one` with the priced reports |
| F6 | NIT | report said "+32 tests" | corrected to "+15 (35 total; 20 on base)" in §2/§3/§5 | this report |
| F7 | NIT | `instance-migration` prose said "Fourteen" | corrected to "Nineteen" | `tests/instance-migration.test.mjs` |
| F8 | NIT | duplicated `routeOf`/`routeOfRecord` and two rate validators | one exported `routeOf` and one exported `readModelRates` beside the ledger; `modelRatesOf` in `index.ts` delegates to it (no second validator) | build green; config-validation test unchanged/green |
| F9 | NIT | route tracking read any session event's `data.provider/model` | only `event.type === 'request/context'` is treated as a route statement | mount code; doctor/mount tests green |
| F10 | NIT | artifact SHA note missing/changed with the moving shared tree | §6/§9 record the mutation-run hash (`97DE6BFF…`) **and** the re-taken hand-off hash (`A6337C…`) | §4 #15, #17 |

Review-fix commands/exit codes are §4 #12–#17; review negative controls are §6a.

## 11. Delta round (independent delta verification: FIXES VERIFIED, N1–N6)

Outcome read: the independent delta verification reproduced the F1 probes (rate change 350 → 450,
mixed routes 1 625, replay/restart, sticky unknown; MC–MF/MJ mutations red on the exact tests,
restore SHA-256 proven) and returned **FIXES VERIFIED** with no BLOCKER/MAJOR and three MINOR test
gaps (N1–N3) plus wording/statement NITs (N4–N6). All were closed in one time-boxed batch
(build + `tests/model-request.test.mjs` only, under the gate lock, external TEMP):

| # | Severity | Finding | Disposition | Proof |
|---|---|---|---|---|
| N1 | MINOR | legacy-row fail-open guard `unpricedBefore` untested (mutation MG green) | added `a row settled before this book priced anything stays unknown when a later report is priced` (pre-migration-shaped row: tokens set, `cost NULL`, `cost_unknown 0`; then a priced report ⇒ flag stays 1 and the money limit refuses `limit-unverifiable`) | MG red (§6b) |
| N2 | MINOR | restart route fallback `route ?? routeOfKey(row.route)` untested (mutation MI green) | added `a settle without an in-memory route falls back to the route recorded on the row` (second settle without a route hint accumulates on the recorded route, 350 → 370, flag untouched) | MI red (§6b) |
| N3 | MINOR | mount route tracking untested (mutation MK green) | added `the mount prices a settlement on its request/context route, and only that event sets the route` (mounted guard: `request/context` b/two then a foreign `tool/call` carrying provider/model; settlements priced 1 500 / 200 on b/two, so the foreign event cannot redirect) | MK red (§6b) |
| N4 | NIT | §10/F4 pointed at §7, but the precision wording lives in §2/A4 | §10/F4 now points at §2/A4; §2/A4 states "makes spend **visible**, not admitted" | this report |
| N5 | NIT | "route the latest *priced* report used" imprecise | §2/A1, §7 and §10/F5 now state that the row's `route` is written by **any** report naming one (priced or not); the write is not gated on a known price, and an unpriced report leaves the row `cost_unknown` (so it stays unverifiable) | this report |
| N6 | NIT | doctor has no `cost_unknown` count | recorded as a boundary (§7): counting unpriced settled rows is a T17-optional extension, not implemented and not claimed | §7 |

Commands: §4 #18–#21. Suite: 35 → **38 tests**, hand-off gate 38/38 exit 0, artifact
`78E3E9070B92A06CBACE4CBCB429E514EBBFB9CC66C5A83BF1ECDEA856A1FA21`; this slice's own sources at
hand-off (`2026-11-07T01:21+05:00`): `model-request.ts`
`BF489A09F63CD1D09079677466E82AD561C61BD2BD35028CC417D502686C2145`, `tests/model-request.test.mjs`
`980963B662C051D1D12D66C4548A9FFC14CFF2C38F93C3923E96AB24F33E363B` (`index.ts`/`app.ts` remain
shared with the T09/T10 slices and may move). No commit; the Lead should rebuild and re-gate on the
final accepted tree.
