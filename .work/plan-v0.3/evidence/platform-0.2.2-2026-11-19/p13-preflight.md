# P-13 — own preflight / loud degradation (E-03) + D-1 host-contract fix

**Slice:** E1 / M1, plan task P-13; board task `task-11`. **Executor:** teammate `runtime-checkout`.
**Date:** 2026-11-19 23:45–00:20 +05:00. **Status: `READY_FOR_REVIEW`** (never PASS).
**MyWork HEAD during the slice:** `de568f2` (other slices' files are dirty in the same tree; the files below are my write scope only).
**Target evidence:** DSH 0.2.2-rc.5 @ `9c2670d3…` (P-09), host-contract table P-11 (`p11-host-contract.md`).

## 1. Commands, exit codes, observations (pinned Node v24.22.1; pnpm 12.4.2 via explicit `pnpm.mjs`; L-03 form)

| # | Command | Exit | Observation |
|---|---|---|---|
| 1 | `pnpm --filter @dsh-mywork/controller --filter @dsh-mywork/web run build` | 0 | controller `lib/index.js` 2.26 MB; web `lib/index.js` 3.7 kB + `lib/client.js` 210 426 B |
| 2 | `pnpm --filter @dsh-mywork/controller run typecheck` | 0 | `tsc --noEmit` clean |
| 3 | `pnpm --filter @dsh-mywork/web run typecheck` | 0 | `tsc --noEmit` clean |
| 4 | `node --test tests/preflight.test.mjs` | **0** | 23/23 pass, 0 fail/cancelled/skipped (`p13-preflight-test.log`) — состояние на момент §1; после §6 (single-source test) и §7 (V-M1 delta fixes) файл даёт **28/28 pass** |
| 5 | **negative control** — fallback removed from `dsh-session.ts`, rebuild, test | **1** | 22 pass / **1 fail**: “falls back to sessionQuery.observeSession on 0.2.2 …”; mutation build exit 0 |
| 6 | restore + rebuild + test | **0** | 23/23 pass again |
| 7 | `node --test tests/host-contract-shape.test.mjs` (P-11 test updated for the fix) | **0** | 23/23 pass |
| 8 | `node scripts/verify-dsh-host-contract.mjs --dsh-checkout C:\...\dsh-0.2.2-rc.5` | **0** | `host-contract: PASS (17 canonical seams, 17 resolved, 1 changed)`; the “still mirrored by MyWork” defect list is now empty |

## 2. D-1 fix (mandatory M1 fix — `sessionController.inspect` removed in 0.2.2)

**Before (0.2.1-era mirror, std FAILED on 0.2.2):** `DshSessionController.inspect` required (`dsh-session.ts:202-216`), 5 call sites (`:730, :738, :857, :936, :1053`), `isSessionController` required `inspect` (`:1263`) → `mountDshRuntime` returned `false` with a console warn, so on 0.2.2 the MyWork session + agent-runtime adapters were **not registered at all**.

**After (this slice, `packages/controller/src/dsh-session.ts`):**
1. `inspect?` is optional on the structural controller mirror; new exported shapes `DshInspectedEvent`, `DshSessionInspection`, `DshSessionObservation`, `DshSessionQuery` (the last mirrors the target’s `sessionQuery.observeSession(sessionId, {signal?, projectionMode?})`; target anchors: method `packages/session-query/session-query/src/index.ts:140`, return type `…/observation.ts:17-41` (`SessionObservation`), options `…/observation.ts:44-49`).
2. New `readDshSession(api, sessionId, signal)` (exported) — prefers `controller.inspect` when the host answers it (0.2.0/0.2.1), otherwise `sessionQuery.observeSession(sessionId, {projectionMode:'none'})`; materializes `{meta:{id,cwd,agentPreset}, events}` from the observation header/events, and **disposes the observation lease** (`Symbol.dispose`, the platform’s caller-owned `Disposable`). With neither reader it throws `DshSessionRefusal('runtime-unavailable', …)` — typed, not silent.
3. All 5 call sites go through `readDshSession` (no direct `.controller.inspect(` left; asserted by test).
4. `mountDshRuntime` now returns a typed result (`DshRuntimeMount`): `{registered:true}` or `{registered:false, refusal:{code, reason, contractChange}}` with codes `session-service-missing` / `session-controller-incompatible` / `session-reader-missing` (the last carries `contractChange:true` and names commit `0c23ad233d`). `sessionQuery` is resolved structurally via `ctx.get('sessionQuery')` and passed into the api when valid.

**Files:** `packages/controller/src/dsh-session.ts`, `packages/controller/src/index.ts` (wiring + re-export of the reader/mount surface for tests). **Tests:** `tests/preflight.test.mjs` (8 D-1 assertions: inspect-preferred, 0.2.2 fallback + lease disposal, neither-reader refusal, mount registers on 0.2.2-shape, mount registers 0.2.1-shape, negative controls for `session-reader-missing`/`session-service-missing`, source guard). Mutation proof row 5 above.

## 3. E-03 preflight and loud degradation

**Host version class (`classifyHostVersion`, exported):** reads `TESTED_VERSIONS`/`SUPPORTED_RANGE`/`TARGET_VERSION` from the single source `scripts/dsh-target.mjs` (`// @ts-expect-error` because repository scripts ship without declarations; no literal copy). Actual host version is read at mount from the launcher-provided `profileContext.installAnchor` manifest (structural `ctx.get('profileContext')`; unreadable ⇒ `unknown`, loud, never “assume compatible”).
Classes and behaviour:
- `tested` — `0.2.2-rc.5`; info line only.
- `untested-in-range` — e.g. `0.2.2-rc.6`, `0.2.3-rc.1`, `0.2.2`; **mandatory structured diagnostic** `host-version-untested` (“compat gate unproven until P-10 re-run on this version”).
- `unsupported` — e.g. `0.2.1-rc.5`, `0.2.2-alpha.2`, `0.3.0`; typed fail-closed `host-version-unsupported`.
- `unknown` — structured warning `host-version-unknown`.

**Required services (E-03 fail-closed):** required set `sessionController`, `agents`, `commands`, `webServer`, `connection`; any missing → `refused:true`, `refusalCode: missing-required-service:<names>`. Optional set (`tokenMeter`, `llm`, `tools`, `sessionQuery`, `productTelemetry`) is reported as `host-service-optional-missing:<name>` warnings without refusing. The session-reader capability (`inspect` vs `observeSession` vs `missing`) is part of the report; `missing` is critical. The runtime-mount refusal is folded in as `runtime-refusal:<code>`.

**Structured diagnostic surface (not only console.warn):** `createHostPreflight(ctx, mount)` builds a `HostPreflightReport` (target, tested set, host version/class, service table, missing required, reader, runtime outcome, diagnostics, refusal code); `emitHostPreflight` emits it as one Cordis event `mywork/host-preflight` on every mount and logs `error` only when refused; the report is attached to the published `myworkController` service (`hostPreflight()` / `attachHostPreflight()`) so the doctor/CLI (T17/P-25) can read it. Tests cover `tested`/`untested`/`unsupported`/missing-required/folded-refusal/event-publication.

**Web (E-03 plan §6D):** `packages/web/src/index.ts` now exports the fail-state contract — `BOARD_FAIL_STATES` = `notMounted/degraded/unauthorized/forbidden/locked/timeout`, `classifyBoardProbe`, `createBoardBootSelfCheck(probe, report, {timeoutMs})`. `packages/web/src/client/index.ts` wires one capability probe at mount against `/api/mywork/v1/board/snapshot` (2xx = MyWork envelope = only success path; 401/403/423/5xx/transport/timeout become named fail states, reported via `console.error` with the state name and exposed by `state()`), owned by `ctx.effect` so unload stops it. Tests cover the mapping, a 401 probe, a throwing probe (degraded), a hung probe (timeout), and a stopped probe (silent).

**Honest partial (BLOCKED item for the UI layer):** the fail state is produced and reported, but **`BoardPanel` does not yet render it** — the board view (`packages/web/src/client/view.ts`) is outside this slice’s write scope; wiring the state into the panel’s render is the visible half of plan §6D and belongs to the Tier2 UI slice (P-25/P-28). Until then the panel’s existing empty state can still be seen; the structured fail state is available to the panel via the self-check handle and is logged by name.

## 4. Boundaries / not verified

- No live or staging DSH profile touched; no full workspace gate run (P-15 is the Lead’s slice; this file reports focused runs only).
- Web fail-state rendering in the panel: not done (above).
- Durable attention-store record for preflight (shared attention subsystem) not written: the report is published as a structured event + service accessor; wiring it into the durable attention writer is P-25/Tier2 (the E-03 wording allows the structured diagnostic event, and durable mapping needs the app store context that P-25 owns).
- `profileContext.installAnchor` is a structural, launcher-provided service, not a published platform API; if a future DSH changes it, the class degrades to `unknown` (reported, not silently compatible).
- No push/commit; controller/web `lib/` artifacts rebuilt on disk (gitignored) for these packages.

## 5. Status

**`READY_FOR_REVIEW`** — D-1 fixed and mutation-controlled (`inspect`-preferred reader + 0.2.2 `sessionQuery.observeSession` fallback + typed refusal; 0.2.2-shape mount registers adapters, mutation red), E-03 host-version classes + required-service fail-closed + structured `mywork/host-preflight` event + web fail-state contract with boot self-check; 23/23 focused tests green twice, typecheck clean, negative control recorded. One honest partial: panel rendering of the web fail state (view.ts out of scope → P-25/P-28).

## 6. P-15 fix: boundary-clean target derivation (M1 gate attempt 3 failure)

**Defect (P-15 gate attempt 3, only red test):** `tests/boundaries.test.mjs:891` — `controller: packages/controller/src/index.ts must not import "../../../scripts/dsh-target.mjs"`. The infrastructure boundary allows only `./`, `@dsh-mywork/*`, `node:*` and `@deepseek-ai/cordis`; the E-03 preflight's import of the repository script violated it. The boundary rule was **not** weakened.

**Fix (minimal, write scope `packages/controller/src/index.ts` + `tests/preflight.test.mjs` only; no new package, no lock change):**
1. Removed the `../../../scripts/dsh-target.mjs` import (and the `@ts-expect-error` residue). The controller now derives the target facts from **its own shipped manifest** at module init: `readFileSync(new URL('../package.json', import.meta.url), 'utf8')` (`node:fs` is already an allowed import; the URL resolves identically from `src/index.ts` and `lib/index.js` because both sit one level under the package root).
2. `HOST_SUPPORTED_RANGE = manifest.engines.dsh` (`^0.2.2-rc.5`); `HOST_TARGET_VERSION` = that range with one leading `>= | > | ~ | ^ | =` operator stripped (`0.2.2-rc.5`); `HOST_TESTED_VERSIONS = [HOST_TARGET_VERSION]`. `classifyHostVersion`, the required-services fail-closed set, the report shape and the `mywork/host-preflight` event are unchanged (behaviour-neutral refactor).
3. `tests/preflight.test.mjs` imports the single source (`SUPPORTED_RANGE`, `TARGET_VERSION`, `TESTED_VERSIONS` from `scripts/dsh-target.mjs` — tests may import it) and asserts the controller's derived constants are equal to it, preserving the chain: `scripts/dsh-target.mjs` → manifests (held by `tests/dsh-target.test.mjs`) → controller derivation (held by `preflight.test.mjs`).

**Commands / exit codes (pinned Node v24.22.1; pnpm 12.4.2 via explicit `pnpm.mjs`; L-03 form; log `p15-gate-fix.log`):**

| Command | Exit | Observation |
|---|---|---|
| `pnpm --filter @dsh-mywork/controller run build` | **0** | `lib/index.js` 2.26 MB, 237 ms |
| `pnpm --filter @dsh-mywork/controller run typecheck` | **0** | `tsc --noEmit` clean |
| `node --test tests/boundaries.test.mjs tests/preflight.test.mjs` | **0** | **56/56 pass**, 0 fail/cancelled/skipped (boundaries full suite incl. controller allowlist green) |
| `node --test tests/dsh-target.test.mjs tests/dsh-target-version.test.mjs` | **0** | 5/5 pass |
| grep `packages/controller/lib/index.js` for `dsh-target.mjs` | 0 matches | the bundled artifact carries no repository-script import either |

`packages/controller/src/index.ts` retains only a **comment** mentioning the script chain; no import specifier reaches outside the boundary. Full gate is re-run by the Lead (P-15 attempt 4), not here.

## 7. V-M1 delta fixes (PASS WITH FINDINGS → task-37)

Source: `verification/m1-review.md` (V-M1: 0 BLOCKER / 1 MAJOR / 1 MINOR / 5 NIT; count corrected per delta-verification NIT D2 — the review lists §3.3–§3.7). Product code was found correct; the fixes below restore the *teeth* of the E-03 evidence and close the documentation NITs. Write scope: `tests/preflight.test.mjs`, `packages/controller/src/dsh-session.ts` (NIT 3.7 only), evidence `p13-preflight.md` + `p15-gate.md`; production behaviour unchanged (no new requirements, no weakened boundary rule).

### 7.1 MAJOR §3.1 — boot self-check now pinned at the mount site

`packages/web/src/client/index.ts` is a classic `__ModuleLoader__` client bundle, so the honest mount-level guard is a **source-level mount guard PLUS the behavioural tests of the same call path** (Lead-approved alternative in task-37; the client half cannot be imported as ESM in `node --test`):
- `apply()` body is extracted from the source and asserted to contain `createBoardBootSelfCheck(probeBoardSnapshot…)`, `selfCheck.start()`, `selfCheck.stop()` (owned by `ctx.effect`), and to reject the V-M1 mutation form `void selfCheck`;
- the probe body must request `/api/mywork/v1/board/snapshot` with `AbortSignal.timeout`, and the reporter must name the fail state via `console.error` / `board boot self-check`;
- behaviour of `createBoardBootSelfCheck` (401 → `unauthorized`, throwing probe → `degraded`, hung probe → `timeout`, stopped → silent) is covered by the existing behavioural tests in the same suite.

### 7.2 MINOR §3.2 — required set pinned literally + missing-`sessionController` case

`HOST_REQUIRED_SERVICES` is now asserted with a literal expectation `['sessionController','agents','commands','webServer','connection']` (a loop over the same export could only shrink silently), and a dedicated case removes **only** `sessionController` and requires `refusalCode === 'missing-required-service:sessionController'` plus the folded `runtime-refusal:session-service-missing` diagnostic.

### 7.3 NIT §3.7 — `event.time` preserved through the 0.2.2 fallback

`DshInspectedEvent` gains optional `time?: number`; the `observeSession` materialization passes `event.time` through when the platform reports it (it does — `SessionEvent.time`; the inspect form always carried it) and does not invent it when absent. Covered by two new assertions (kept when present, tolerated when absent).

### 7.4 NITs §3.3–§3.6 — evidence hygiene

- `p15-gate-attempt4.log` (byte copy of the accepted `p15-gate.log`) and `p15-gate-attempt3.log` (byte copy of `p15-gate-attempt3-failed.log`) deleted; the real `-failed` logs and the accepted `p15-gate.log` remain (hash comparison recorded before deletion: attempt4 `D45BA86E…`=`p15-gate.log`, attempt3 `2836B1F6…`=`attempt3-failed.log`).
- `p15-gate.md`: duration corrected to the log value `GATE_DURATION_S=1390.6`.
- §1 row 4 note added: 23/23 was the §1-time count; after §6/§7 the file is 28/28.
- §2 anchor corrected: `observeSession` is `session-query/src/index.ts:140`; `observation.ts:17-41` is the `SessionObservation` type and `:44-49` the options type.

### 7.5 Delta-verification (commands, exit codes, mutation + restore)

| # | Command / mutation | Exit | Observation |
|---|---|---|---|
| 1 | `pnpm --filter @dsh-mywork/controller run build` | **0** | controller `lib/index.js` 2.26 MB |
| 2 | `pnpm --filter @dsh-mywork/controller run typecheck` | **0** | clean |
| 3 | `node --test tests/preflight.test.mjs` (after fixes) | **0** | **28/28 pass**, 0 fail/cancelled/skipped |
| 4 | **Mutation A** (`selfCheck.start()` → `void selfCheck`, web client source; no web rebuild needed for the source guard) | **1** | 28 tests / 27 pass / **1 fail**: `apply() creates the capability probe, starts it and owns it with ctx.effect` |
| 5 | Restore A (`Copy-Item` backup; source SHA256 equal `68E874F7…D01F`) + `pnpm --filter @dsh-mywork/web run build` | 0 | `lib/index.js` SHA256 `482D00C8…CB61A` and `lib/client.js` `ECF81C85…7A83` **byte-identical to pre-mutation** |
| 6 | **Mutation B** (remove `'sessionController'` from `HOST_REQUIRED_SERVICES`; rebuild controller) | **1** | 28 tests / 26 pass / **2 fail**: `reports a tested host as ready…`, `a missing sessionController alone is named…` |
| 7 | Restore B (`Copy-Item` backup; source SHA256 equal `47FB4A30…E5A8`) + rebuild | 0 | `lib/index.js` SHA256 `3544C10E…8C9A` **byte-identical to pre-mutation** |
| 8 | `node --test --test-concurrency=1` over preflight + boundaries + all `tests/web-*.test.mjs` + 5 attention suites | **0** | **298/298 pass**, 0 fail/cancelled/skipped/todo (serialised: the suites share `.tmp/t08-attention-libs`, a parallel ad-hoc invocation races EBUSY on that gitignored fixture; the canonical runner runs them serially and P-15 gate is green) |
| 9 | `git status --porcelain -- packages/controller/src packages/web/src tests/preflight.test.mjs` | — | only the intended source/test edits (`dsh-session.ts`, `tests/preflight.test.mjs`); `packages/web/src/client/index.ts` restored byte-identical |

Mutation semantics: both mutations that V-M1 found green now turn the targeted suite **RED**, and each restore proves byte-identical sources and byte-identical built `lib/` artifacts before the final green run.

## 8. M2 fix F-17-1 — runtime mount waits for the required host services (appReady ordering)

Discovered by the P-17 staging execution (see `p17-execution.md`): on DSH **0.2.2** the web-app row `web-startup` provides `sessionController`/`webserver`/`web-runtime`/`connection` only **after** the launcher commits `appReady`, while profile rows (MyWork's bundle patch rows) mount **before** that commit. The board routes already survived this because they mount through `ctx.inject(['webServer','connection'])`; the session/agent-runtime adapters used a one-shot `mountDshRuntime(ctx, adapters)` at `apply` time, so on the target release they were never registered and the E-03 preflight published a false-negative `missing-required-service:sessionController,connection` refusal in an otherwise fully mounted staging host (both MyWork rows active, all host services present at settle). No E-03 requirement was weakened.

**Fix (write scope: `packages/controller/src/index.ts`, `tests/preflight.test.mjs`):**
1. New exported `mountDshRuntimeWhenHostReady(ctx, adapters, onMount)` — the mount runs inside `ctx.inject([...HOST_REQUIRED_SERVICES], scoped => …)`; the callback runs exactly when every required service exists (no polling, no timeout), then `mountDshRuntime(scoped, adapters)` and `createHostPreflight(scoped, runtime)` are evaluated against the ready host.
2. `apply()` publishes an **honest transient** report at mount time: `createHostPreflight(ctx, { registered: false, refusal: TRANSIENT_HOST_SERVICES_PENDING })` (refused, never fake success; the exported constant names the appReady-ordering reason), then `mountDshRuntimeWhenHostReady` recomputes the final report and `attachHostPreflight`/`emitHostPreflight` so the doctor accessor and the structured event reflect the final state.
3. New tests: transient report stays refused and names the missing services; the mount registers **zero** adapters before the injected callback and exactly two after it, with `runtime:{registered:true}`, `preflight.refused:false`, `sessionReader:'observeSession'`; source guard rejects the old one-shot form.

**Commands / exit codes (pinned Node v24.22.1):**

| # | Command / mutation | Exit | Observation |
|---|---|---|---|
| 1 | `pnpm --filter @dsh-mywork/controller run build` | **0** | controller `lib/index.js` 2.26 MB |
| 2 | `pnpm --filter @dsh-mywork/controller run typecheck` | **0** | clean |
| 3 | `node --test tests/preflight.test.mjs tests/boundaries.test.mjs` | **0** | **63/63 pass** (preflight 31, boundaries 32), 0 fail/cancelled/skipped; boundaries allowlist unchanged |
| 4 | **Mutation F** — helper body changed to the old one-shot call (bypass `ctx.inject`), rebuild | **1** | 31 tests / 30 pass / **1 fail**: `defers the mount until inject fires, then registers both adapters and recomputes a non-refused report` |
| 5 | Restore from `Copy-Item` backup + rebuild | 0 | source SHA256 equal; controller `lib/index.js` SHA256 `E980D71F0CF63270` **byte-identical to pre-mutation**; final `node --test tests/preflight.test.mjs` = **0, 31/31** |

Post-fix validation of the real staging host (install/dump-config/boot with `runtime.registered=true`) is recorded in `p17-execution.md`; the tarball SHA256 after the fix is recorded in `p18-repack.md` (the earlier 0.2.0 tarball hashes are superseded by the repack from the fixed HEAD).

**Post-fix staging result (P-17 execution, HEAD `93b972e` tarballs):** boot exit 0, both MyWork rows `state=2`, `runtime.registered=true`, `hostPreflight.refused=false`, `sessionReader='observeSession'`, `versionClass='tested'`; one transient mount-time `REFUSED` stderr line remains (honest pre-`appReady` state, superseded by the final report — documented in `p17-execution.md` §2; no E-03 weakening).

## 9. M2/M3 fix F-20-1 — session lookup through `ctx.get` (Cordis 4.1.0 strict access)

Found by the P-20 fake-model rehearsal, not by P-19 (the HTTP matrix does not exercise model requests): the first model request through the MyWork runtime failed with `cannot get property "sessions" without inject` (`turn/end reason error UNKNOWN`). Root cause: `mountModelRequestGuard`'s `sessionById` read `ctx.sessions` **directly** without declaring an `inject`; Cordis **4.1.0** rejects a raw service-property read even through optional chaining (4.0.5 tolerated it). Effect if shipped: **every MyWork attempt would fail on its first model request after cutover** — an M2/M3 blocker.

**Fix (commit `6147585`):** new exported `sessionById(ctx, sessionId)` resolves the live Session through the inject-free supported accessor `ctx.get('sessions')`; the guard is wired as `sessionById: id => sessionById(ctx, id)`. Audit of `packages/controller/src` + `packages/web/src` for other raw `ctx.<platform-service>` reads: none (remaining `ctx.*` in `decision-delivery.ts` are MyWork's own context object per W02 §2; `budget-meter.ts:7` and the new doc-block are comments). Regression tests (3): lookup works through `ctx.get` without inject; absent/partial `sessions` service → `undefined`, no throw; source guard rejects the raw `ctx.sessions` cast/read.

| # | Command / mutation | Exit | Observation |
|---|---|---|---|
| 1 | `pnpm --filter @dsh-mywork/controller run build` | **0** | controller `lib/index.js` 2.26 MB |
| 2 | `pnpm --filter @dsh-mywork/controller run typecheck` | **0** | clean |
| 3 | `node --test tests/preflight.test.mjs tests/boundaries.test.mjs` | **0** | **66/66 pass** (preflight 34, boundaries 32), 0 fail/skip |
| 4 | **Mutation F-20-1** — revert `sessionById` to the raw `ctx.sessions` read, rebuild | **1** | 34 tests / 31 pass / **3 fail** (`resolves a live Session through ctx.get…`, `a host without the sessions service…`, `source guard: …no raw ctx.sessions read`) |
| 5 | Restore from `Copy-Item` backup + rebuild | 0 | source SHA256 equal; rebuilt `lib/index.js` deterministic (`6A5B6565…A827`, re-build returns the same hash); final `node --test tests/preflight.test.mjs` = **0, 34/34** |

The fixed bundle was repacked (repack 3, `p18-repack.md` §5), staging was reinstalled/rebooted (`p17-execution.md` §6), and the P-20 rehearsal then completed (`p20-canary.md`).

