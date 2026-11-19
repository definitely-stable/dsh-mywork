# P-11 — host-contract smoke: canonical seams on exact DSH 0.2.2-rc.5

**Slice:** E1 / M1, plan task P-11; board task `task-7`.
**Executor:** teammate `runtime-checkout`. **Date:** 2026-11-19 23:20–23:50 +05:00.
**Status: `READY_FOR_REVIEW`** (never PASS). **One open defect (D-1) forwarded to P-13 — see §5.**
**MyWork baseline during the run:** HEAD `de568f2` (tree dirty by other slices: 22 entries; no files outside my write scope were touched).
**Target:** `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` @ `9c2670d3bce5275e0d1610272958121af87787bb` (P-09 evidence: `p09-dsh-build/`).
**Artifacts:** `scripts/verify-dsh-host-contract.mjs` (new), `tests/host-contract-shape.test.mjs` (new), logs `p11-host-contract.log`, `p11-host-contract-test.log`.

## 1. What the slice runs

Two evidence layers, kept apart in the script output:

1. **process level** — a real target host process boots from *this* checkout with an isolated `DSH_HOME` under `%TEMP%` (pinned Node v24.22.1, `--import tsx/esm apps/cli/src/bin.ts`): sdk-minimal composition dump, clean sdk-minimal boot, and a `web` profile composition dump that lists the rows providing the canonical services.
2. **structural level** — each canonical §6C seam is located in the target sources by `git grep` (file:line recorded), and the MyWork mirror is checked for the same call form. Where the form matters, an explicit shape pattern is asserted (e.g. `@Remote('create')`, `follow(request: SessionFollowRequest`, `measure(session: Session`, `register(definition: ToolDefinition`, `kind/path/handler` route mirror).

| # | Command | Exit | Duration |
|---|---|---|---|
| 1 | `"<pinned node>" scripts/verify-dsh-host-contract.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` | **0** | 8.2 s |
| 2 | `"<pinned node>" --test tests/host-contract-shape.test.mjs` | **0** | 3.5 s (23/23 pass, 0 fail/cancelled/skipped) |

Script preflight PASSed on the exact target: HEAD `9c2670d3…`, clean worktree, repository/app-boot version `0.2.2-rc.5`, local tag `analysis-dsh-v0.2.2-rc.5` (release tag `dsh-v0.2.2-rc.5` is not in the local source repo; same commit, documented in P-09).

### Process level (real 0.2.2 processes; none touched the live profile)

| Step | Exit | Observation |
|---|---|---|
| `--profile p11-contract --from-default-profile sdk-minimal --dump-config` (isolated `DSH_HOME`) | 0 | composed sdk-minimal tree printed |
| `--profile p11-contract` clean boot (stdin EOF) | 0 | host composed + mounted the target tree and exited cleanly (3.3 s) |
| `--profile p11-web --from-default-profile web --dump-config` | 0 | rows providing canonical services present: `session-controller`, `webserver`, `connection`, `session-query`, `tools`, `token-meter`, `llm` |

**Classification honest:** process-proven = "the target host boots from this checkout and its loader composition contains the row that provides the seam". **Callable-level process proof for the individual methods was NOT achieved**: the live-service probe requires launcher-provided `cmdlineArgs`/readiness (an in-process web-profile boot via the checkout's own `production-profile.ts` fixture got to mount but reported `web-startup waiting for cmdlineArgs`, `session-controller waiting for fileUploads`, `webserver/web-runtime waiting for webStartup`; diagnostic preserved in `.tmp/p11-probe/inproc-result.json`). Those seams are therefore marked **structural**, not process-proven; the staging profile with real launcher services is P-17/P-19 scope.

## 2. Seam → status table (17 catalogue entries; canonical §6C = 14 seams, client slots+locale counted as one)

`target` is the checkout source evidence (file:line); `works` = structural presence; `changed` = target no longer answers the caller form.

| Seam | Target status | Target evidence | MyWork mirror | Class |
|---|---|---|---|---|
| `sessionController.inspect` | **CHANGED (removed)** | absent in `packages/api/session-controller/src`; removal commit `0c23ad233d` | stale: 5 call sites | structural + **D-1** |
| `sessionController.resolveAgent` | works | `packages/api/session-controller/src/agent.ts:130` | present | structural |
| `sessionController.create` | works | `…/index.ts:306 @Remote('create')` | present | structural |
| `sessionController.list` | works | `…/index.ts:281 @Remote('list')` | present | structural |
| `sessionController.follow` | works | `…/index.ts:610 follow(request: SessionFollowRequest …)` | present | structural |
| `sessionController.prompt` | works | `…/client/sessions/session.ts:270` | present | structural |
| `sessionController.cancel` | works | `…/commands.ts:526 cancel(request: SessionCancelRequest)` | present | structural |
| `sessionController.selectModel` | works | `…/index.ts:316 @Remote('selectModel')` | present | structural |
| `agents.get` | works | `packages/core/agent/src/index.ts:246 class AgentRegistry extends Service` | present (`DSH_AGENTS_SERVICE='agents'`) | structural |
| `commands.execute` | works | `packages/interaction/commands/src/index.ts:263 class CommandRuntime` | present (`DSH_COMMANDS_SERVICE='commands'`) | structural |
| `tokenMeter.measure` | works | `packages/llm/token-meter/src/index.ts:151 measure(session, requestHeader?)` | present | structural |
| `llm.{listProviders,listModels,resolveModelInfo}` | works | `packages/llm/llm/src/index.ts:275/498/775` | present | structural |
| `tools.register` | works | `packages/core/tools/src/index.ts:128 register(definition: ToolDefinition, …)` | present (`review-run.ts:686-688`) | structural |
| `webServer.register` + `connection.requestRejection` | works | `packages/host/webserver/src/index.ts:445`; `packages/client/connection/src/rpc-host.ts:123` | present, `kind: 'exact'`+`handler` shape (`web-routes.ts:121-129`) | structural |
| `productTelemetry` (optional probe) | optional, present in composition | `packages/bundle/web-app/tests/product-analytics.spec.ts:46` (no production provider resolved by name in `packages` — MyWork treats it as optional) | present | structural/optional |
| client `slots` + `locale` | works | `packages/client/locale/src/client/index.ts:588 provide('locale')`; slot contributions use `ctx.slots.inject` | `inject = ['slots','locale']`, seats `sidebar.panellist`/`main` | structural |
| Cordis core (`Service`, `ctx.effect`, `ctx.inject`) | works | `vendor/cordis/src/events.ts:143` etc. | `extends Service` (`index.ts`) | structural |

Audit correction: W2 `01-api-surface.md` row 1 described the MyWork route as `{method:'exact', …}`; the source is `{kind:'exact', path, handler}` (`packages/controller/src/web-routes.ts:121-129`), which matches 0.2.2 `WebRoute`. No defect, documented because the audit text contradicts the source.

## 3. Defect D-1 (open) — `sessionController.inspect` removed in 0.2.2; MyWork adapters would not mount

- **Target change:** commit `0c23ad233d` `refactor(session-controller): remove unused inspection facade` deletes `SessionController.inspect(sessionId, signal)` (`packages/api/session-controller/src/index.ts`, `agent.ts`, `commands.ts` in the 0.2.1 tree `b830ec9…`; verified by `git log -S inspect` and `git show 0c23ad233d` on the target checkout). Replacement reader used by the target itself: `ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none' })` (returns `header`, `inheritedEventCount`, `events`).
- **MyWork impact:** `DshSessionController.inspect` is declared at `packages/controller/src/dsh-session.ts:202-216` and called at `:730`, `:738`, `:857`, `:936`, `:1053`. `isSessionController()` requires `typeof value.inspect === 'function'` (`:1260-1270`), and `mountDshRuntime` refuses the controller when it does not match (`:1222-1227`) — so on 0.2.2 the session/agent-runtime adapters are **not registered at all** (fail-soft warning, no error).
- **Fix NOT applied in this slice.** It is not a one-line rename: the mount contract must prefer `inspect` and fall back to `sessionQuery.observeSession`, with a focused test and a typed refusal when neither exists — that is exactly the E-03/P-13 mount rework (P-13 owns `index.ts`/`app.ts` and the fail-closed diagnostics). Proposed minimal shape for P-13: add a structural `DshSessionQuery` mirror, insert a `readSession` capability into `DshSessionApi` (controller.inspect → sessionQuery.observeSession fallback, events materialized), switch the 5 call sites, and relax `isSessionController` to accept "inspect OR observeSession" while P-13's preflight reports the missing capability loudly instead of the current silent `warn`.
- **Not blocked:** all other 16 catalogue entries match; D-1 is the only contract divergence found.

## 4. Files / boundaries

Changed (my write scope only): `scripts/verify-dsh-host-contract.mjs`, `tests/host-contract-shape.test.mjs`; this evidence + two logs. `packages/controller/src/dsh-session.ts` **not** modified (D-1 fix deferred to P-13, explicitly recorded above).

Not verified / boundaries: callable-level invocation of every seam method inside a launcher-composed target host (needs P-17 staging profile); GUI/HTTP end-to-end; MyWork bundle mount on 0.2.2 (P-19); `inspect` replacement callability (structural only until P-13 fix); productTelemetry production provider not resolvable by name in `packages` (treated optional); no live profile, no staging dir, no working checkout writes; no push/commit.

## 5. Status

**`READY_FOR_REVIEW`** — process-level: target host boots from the exact checkout and the web-profile composition contains every provider row (exit 0, logs captured); structural: 17/17 catalogue entries resolved, 23/23 test assertions pass; one real contract change documented (D-1) and its fix assigned to P-13 (typed mount rework), not silently skipped.

## 6. D-1 closure (P-13, 2026-11-20)

D-1 was implemented in the P-13 slice, not merely deferred — see `p13-preflight.md` §2 for the before/after and mutation control. Summary: `readDshSession` prefers `sessionController.inspect` and falls back to `sessionQuery.observeSession` (0.2.2, lease disposed), all 5 inspect call sites migrated, `mountDshRuntime` returns a typed `{registered:false, refusal}` instead of a silent warn, and a 0.2.2-shape mount now registers both adapters (test `tests/preflight.test.mjs`). Re-running this P-11 script after the fix still exits 0 and the “contract changes still mirrored by MyWork” defect list is empty; `tests/host-contract-shape.test.mjs` was updated to assert the migrated mirror (`dsh-session.ts` has no direct `.controller.inspect(`, has `readDshSession` + `sessionQuery?.observeSession`) and passes 23/23.
