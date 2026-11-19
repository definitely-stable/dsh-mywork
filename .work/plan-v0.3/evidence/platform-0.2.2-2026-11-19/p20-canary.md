# P-20 — bounded canary: fake-model rehearsal через production AttemptRunPort → DshAgentRuntime

**Срез:** E2/M2, plan task P-20; board `task-29` (+ M2/M3-fix F-20-1: `task-43`).
**Исполнитель:** teammate `runtime-checkout`. **Дата:** 2026-11-20 02:46–03:20 +05.
**Статус: `READY_FOR_REVIEW`** (приёмка — owner; никогда не PASS). **Precondition:** P-19 staging matrix accepted (commit `0652910`), staging GUI работал на `192.168.31.246:3080`.
**Вердикт reheПетиции:** **completed** через production-путь, бюджеты удержаны; это доказательство оркестрации/sizing/tool-execution на **fake model**, НЕ provider-поведения.

## 1. Найденный и исправленный дефект F-20-1 (реальный, не артефакт стенда)

Первый прогон rehearsal дошёл до первого model request и упал: `turn/end reason error {code:UNKNOWN, message:"cannot get property \"sessions\" without inject"}`. Stack: `mywork controller lib sessionById → llm/stream listener → ReactLoopAgent.step`. Причина: `packages/controller/src/index.ts` (`mountModelRequestGuard({ sessionById: … })`) читал `ctx.sessions` напрямую без объявленного `inject`; **Cordis 4.1.0** это запрещает даже через optional chaining — на 4.0.5 терпелось. Это означало: **любой** model request через MyWork упал бы после cutover (P-19 HTTP-матрица model-путь не трогает).
Fix `6147585` (`fix(controller): resolve sessions through ctx.get without inject (F-20-1)`): новый exported `sessionById(ctx, sessionId)` использует inject-free `ctx.get('sessions')`; regression-тесты + source guard; mutation red/restore (focused: build 0, typecheck 0, preflight+boundaries **66/66 exit 0**, mutation **exit 1** 3 fail, restore byte-identical; см. p13-preflight.md §9). Аудит controller/web src: других raw `ctx.<platform-service>` чтений нет (остальные `ctx.*` — MyWork own context object в decision-delivery, документировано W02 §2). Tarballs перепакованы: **repack 3** от HEAD `6147585` (`p18-repack.md` §5); staging clean-reinstall + reboot (`p17-execution.md` §6). Rehearsal ниже выполнен уже на repack-3 артефактах (installed controller `lib/index.js` SHA256 `6A5B6565…` = packed).

## 2. Форма прогона (изолированная; live/accepted staging не изменялись)

- **Host:** target checkout `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` (всегда, не live). Boot через launcher `runProfile` в driver-процессе (тот же код, что `dsh --profile web`) — GUI/PID staging не использовался и не останавливался.
- **DSH_HOME:** `C:\DSH-Backups\migration-20261119-rc5\p20-home` — копия **accepted staging profile** (`profiles/web` manifests+patches+node_modules, install из repack-3 tarball'ов). После прогона p20-home удалён.
- **Fake model (zero provider I/O / no credentials):** overlay `p20-fake-model.patch.yml`: `insert` строки `llm-replay` (`@deepseek-ai/dsh-llm-replay`, keyless replay adapter, providers `opencode-go/fake-replay`, model `deepseek-v4.1-flash`, reasoningEfforts `low/medium/high/max`); реальные llm-row'ы (`llm-pi-ai`, `llm-deepseek`, `llm-deepseek-account`, `deepseek-account`) **disabled**; дополнительно disabled для чистоты rehearsal: `auto-continue` (мог вмешаться в шаги/бюджет), `session-title-llm` (лишний model call съедал бы записанный replay-сценарий), `dsh-context`, UI/context/market/modsearch rows, stale antigravity rows. Webserver overlay → loopback `127.0.0.1:3096` (без конфликта с live GUI 6798/staging 3080).
- **Fixture:** committed snapshot `snapshots/web/minimal-preset/session.v4.jsonl` (2 model settlements: tool-call + final text, usage записан) скопирован в изолированный fixture и программно адаптирован: `bash`→`pwsh`, аргументы tool-call → `Set-Content … CANARY-SENTINEL.txt` (с обязательным `description`), команда/usage сохраняют replay-семантику; replay derivation: каждый `assistant/message` = один script entry.
- **Production path:** `DshAgentRuntime` + `createAttemptRunPort` из built MyWork controller (HEAD `6147585`), один attempt: preset `standard`, permission `workspace-write`, route `opencode-go/deepseek-v4.1-flash`, reasoning `max`; отдельный git repository + **detached git worktree**; file-backed checkpoint store.
- **Бюджетные guard'ы:** hooks `agent/pre-step`/`agent/request` (≤6 requests, ≤100k tokens + 8k output margin), `session/event` usage accounting, wall 180 s, abort signal + stop-reason; **counters не сбрасывались** (fake usage не тратит credits).

**Отклонение окружения ( documented):** первый tool-call упал не из-за args, а из-за platform `sandbox-local windows-acl`: `grantWrite(<worktree под H:\Repo>) failed Win32Error 5` → команда не запускалась. Причина — ACL/local-machine, не MyWork; rehearsal перезапущен с тем же отдельным git worktree, размещённым в local temp (`C:\Users\Dmitry\AppData\Local\Temp\p20-canary-workroot`), где sandbox grant работает; **permission остался `workspace-write`**, никакого escalation не использовано. Это ограничение отражает sandbox-окружение этой машины, не продукт; при cutover-real smoke worktree должен лежать в пути с рабочим ACL (или P-28/P-19 sandbox-check).

## 3. Результат (final run; evidence `p20-result.json`)

| Поле | Значение |
|---|---|
| attempt | `p20-fake-model-20261120`, runId `mywork-attempt-p20-fake-model-20261120`, sessionId `session-7870d017…` |
| route | `opencode-go` / `deepseek-v4.1-flash` / `reasoningEffort=max` |
| replay provider | `[{"id":"opencode-go","name":"fake-replay"}]` (catalog from llm-replay) |
| **outcome** | **`completed`**, `turn/end reason=completed`, `agentErrors=0`, `stopReason=null`, wallHit=false |
| steps/requests | **2** (limit 6) — tool-call step + final answer step |
| usage (recorded replay) | **28 tokens** (`[14,14]`, limit 100k); tokenMeter estimate `totalTokens=11 874`, `source='estimated'`, charge `known 11 874 tokens`, cost unknown (no in/out split — by design for estimated baseline) |
| tool execution | `toolNames=["pwsh"]`; sandbox executed real PowerShell; **sentinel file создан**: `CANARY-SENTINEL.txt` = `DSH-022-RC5-FAKE-MODEL` (worktree pristine+new file) |
| budgets | requests 2/6 ✓, tokens 28/100000 ✓, estimate 11 874+8192 < 100k ✓, wall <180 s (driver 9.3 s, boot 4.3 s) ✓ |
| shutdown | launcher `shutdown.shutdown(0)` → graceful:done exit **0**; driver exit **0** |

## 4. Proved / NOT proved (явно)

**Proved:**
- production path `AttemptRunPort → DshAgentRuntime → DshSessionAdapter` работает на DSH 0.2.2-rc.5 с моделью через `llm` registry (fake replay): session created/adopted, model request admitted, assistant tool-call streamed, реальный `pwsh` инструмент исполнен через sandbox, tool-result вернулся, второй model call, turn completed;
- orchestration/budget guard'ы работают (requests/usage/wall accounting, stop-reason, charge/bridgeMeasurement; отказ-guard не понадобился);
- token-sizing: estimate 11 874 tokens для system+tools+turn — соответствует ожидаемому масштабу и ниже лимитов;
- graceful shutdown production launcher'ом.
**NOT proved:**
- **provider behavior/качество модели** — детерминированный replay, zero provider I/O, никаких credentials не использовано; нельзя предъявлять как real-provider evidence;
- production SQLite checkpoint / scheduler claim-review-integration / native crash-restart path — rehearsal использовал file-backed checkpoints (без scheduler/claims/review);
- production usefulness/latency/p95; поведение на реальных объёмах доски;
- sandbox `workspace-write` ACL grant на H:\Repo path (см. отклонение) — worktree был в temp; product-sandbox на cutover остаётся P-28/P-19 smoke.

## 5. Cleanup / safety

- rehearsal state жил только в `p20-home` (удалён) и temp-worktree (удалён); **canary rows в accepted staging/live отсутствуют по построению**.
- accepted staging: hash манифестов `profiles/web` до/после P-20 — **diff=0** (`STAGING_UNCHANGED_DURING_P20=True`; 9 manifest files); staging GUI оставлен запущенным на `192.168.31.246:3080` (PID 11392) для P-19 re-probe.
- live-профиль: 5 manifest hashes равны `backup-live-home` (P-21 rollback data) — **live не тронут**.
- Токены: все evidence-копии boot/run-логов redacted (`token=<redacted>`), скан `p20-*` evidence → 0 token-паттернов; raw-логи остаются только в staging (не коммитятся).
- Counters/leases не сбрасывались; ни одного реального provider-запроса не сделано.

## 6. Evidence-файлы

`p20-canary.md` (этот), `p20-result.json` (полный driver-отчёт: steps/requests/usage/charge/budget/events/agentErrors), `p20-run.out.redacted.log`, `p20-run.err.redacted.log`, `p20-driver.mjs` (scratch-снимок), `p20-fake-model.patch.yml`, `p20-fixture.jsonl`; плюс `p13-preflight.md` §9 (F-20-1 fix), `p18-repack.md` §5 (repack 3), `p17-execution.md` §6 (staging reinstall/reboot на repack 3).
