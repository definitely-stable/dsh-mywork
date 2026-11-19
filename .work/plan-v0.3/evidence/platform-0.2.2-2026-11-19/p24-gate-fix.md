# P-24 gate fix — runtime.test fake host must satisfy the deferred host-ready mount

**Slice:** post-cutover M4 fix from the P-24 gate on frozen HEAD `0869ffb`; board `task-49`.
**Executor:** teammate `runtime-checkout`. **Date:** 2026-11-20 04:26–04:40 +05.
**Status: `READY_FOR_REVIEW`** (owner commits; this file is the evidence). **Write scope used:** `tests/runtime.test.mjs` only — **no product code changed**.

## 1. Defect (regression from the correct F-17-1 design)

P-24 gate on frozen HEAD `0869ffb` failed one test:
`tests/runtime.test.mjs:725` — *the controller registers both DSH ports and unload removes them*: `adapters.list(...)` was `[]`.
Root cause: the controller now mounts its session/agent-runtime adapters through `mountDshRuntimeWhenHostReady` → `ctx.inject(HOST_REQUIRED_SERVICES)` where the required set is `sessionController, agents, commands, webServer, connection` (F-17-1: those services exist only after the launcher commits `appReady`). The test's `fake-dsh-services` plugin provided only three of the five, so the faithful Cordis inject callback never fired and no adapter was registered. The product behaviour is correct (both staging and the live 0.2.2 host provide all five after `appReady`; P-17/P-20 evidence). This is a test-vs-design mismatch, not a product regression.

## 2. Fix (test-only, assertions unchanged)

In the same `fake-dsh-services` plugin of the target test, provide the missing required services as honest minimal fakes:
- `webServer`: `{ register: () => () => {} }` — the mount registers board routes through `ctx.inject(['webServer','connection'])`; this fake accepts a route and returns its disposer, as the platform contract does.
- `connection`: `{ requestRejection: () => undefined }` — the fence answers "allowed" for an unauthenticated fake request.

The test still uses a real `new Context()` (faithful Cordis `inject` semantics: the callback fires only when every required service is provided), so no assertion was weakened; the test's intent (both ports registered with their declared contract versions, session port refused for `scopedTools`, runtime start/events through the adapters, unload removes both registrations) is untouched. Diff: `tests/runtime.test.mjs` **+7 lines, 0 removed**.

## 3. Commands / exit codes / mutation control (pinned Node v24.22.1)

| # | Command / mutation | Exit | Observation |
|---|---|---|---|
| 1 | `node --test tests/runtime.test.mjs` (fixed) | **0** | **21/21 pass**, 0 fail/cancelled/skipped (whole file, not only the target test) — `p24-gate-fix-tests.log` |
| 2 | **Mutation** — remove the `connection` fake from `fake-dsh-services` (still faithful inject) | **1** | 21 tests / 20 pass / **1 fail**: `✖ the controller registers both DSH ports and unload removes them` — proves the test reflects the deferred contract — `p24-gate-fix-mutation.log` |
| 3 | Restore from `Copy-Item` backup | 0 | source SHA256 equal (`0C341DCF…8873`), file back to the fixed content |
| 4 | `node --test tests/runtime.test.mjs` (restored) | **0** | 21/21 pass again |

State: HEAD `ae3ecc1`; `git diff --stat '0869ffb..HEAD' -- ':!*.md'` = empty (all later commits are docs-only), so the fix applies to the frozen code exactly; the only change in this slice is `tests/runtime.test.mjs` (uncommitted, for the Lead to commit). No live profile, staging, cutover artifacts or product sources touched.

## 4. Boundaries

- Does not re-run the P-24 gate itself (Lead owns the gate); it proves the one failing test and the whole `tests/runtime.test.mjs` file are green on the frozen code.
- The fake `webServer`/`connection` are deliberately minimal: they prove the deferred mount wiring and the adapter registry lifecycle the test asserts; they are not a platform simulator.
- P-25/P-27 (`task-44`) remains a separate, already-reported slice and is unaffected by this test-only fix.
