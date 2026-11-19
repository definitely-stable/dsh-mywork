# 03 — Гейты: реальный прогон 2026-11-19

## 1. Окружение и команда

- **Канонический вход**: `corepack pnpm run check` (`package.json:16` → `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs check`; шаги: runtime → typecheck → build → smoke → tests → plan → ledgers, `scripts/workspace.mjs:11-16`).
- **[C] Отказ при штатном `node`**: на машине `node --version` = **v26.13.0**; `scripts/check-runtime.mjs` корректно отказывает: `"Node 26.13.0 is not on the supported production line (Node 24, pinned 24.22.1)"`, `exit 1` — до остальных шагов гейт не доходит. Лог сохранён отдельно: **`gate-check-env-refusal.log`** (это исходный smoke-прогон канонической команды).
  - Причина: `scripts/check-runtime.mjs:26-29` (`PINNED_NODE='24.22.1'`, `SUPPORTED_NODE_MAJOR=24`); политика S5-03, `.github/workflows/ci.yml:18-23`.
- **[C] `corepack` отсутствует** на PATH (в `C:\Program Files\nodejs` нет corepack), а первый `pnpm` на PATH — битый store-shim (`'"H:\.pnpm-store\...\node_modules\pnpm\pnpm"' is not recognized`). Поэтому использован не-канонический, но эквивалентный вход:
  - Node: `C:\Program Files\WindowsApps\OpenAI.Codex_26.1111.2228.0_x64__2p2nqsd0c76g0\app\resources\cua_node\bin\node.exe` = **v24.22.1** (ровно пин; в системе также есть `C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe` = v24.22.1);
  - pnpm: `node <H:\.pnpm-store\v11\links\@\pnpm\12.4.2\…\node_modules\pnpm\bin\pnpm.mjs> run check` (pnpm 12.4.2 = `packageManager`), `npm_execpath` указывает на тот же `pnpm.mjs`;
  - env: `PATH` с pinned-node первым, `TEMP=TMP=C:\Users\Dmitry\AppData\Local\Temp` (вне репозитория — требование проекта к real-bd фикстурам), `NODE_OPTIONS=--max-old-space-size=8192` (`pnpm-workspace.yaml:35-49`).
- **[C] Итог: `GATE_EXIT=0`**, старт `2026-11-19T02:14:22`, конец `02:38:24` (≈24 мин). Полный лог: **`gate-check.log`** (278 742 байт, 3105 строк); пошаговые логи: **`.tmp/checks/29620/{runtime,typecheck,build,smoke,tests,plan,ledgers}.{out,err}.log`**.

## 2. Результаты по шагам (все — из полного прогона)

| Шаг | Итог | Факты/цифры | Артефакт |
|---|---|---|---|
| runtime | **PASS** | `node=24.22.1, pinned=true, sqliteVersion=3.53.4, sqliteWalResetSafe=true, accepted=true, reasons=[]` | `.tmp/checks/29620/runtime.out.log` |
| typecheck | **PASS** | `Scope: 15 of 16 workspace projects`; `tsc --noEmit` по всем 15; вывод только `$ tsc …` строки | `typecheck.{out,err}.log` |
| build | **PASS** | 15 пакетов; `web: wrote lib/client.js (205056 bytes)`; tsdown 0.22.2/rolldown 1.1.5; в `build.err.log` только `[PLUGIN_TIMINGS]`-заметки (3 378 байт, не ошибки) | `build.{out,err}.log` |
| smoke | **PASS** | 14 шагов `ok`, финальная строка `smoke: all steps passed`; реально монтирует controller в изолированный home, проверяет schema, diagnostics, config-rejection, adapters | `smoke.{out,err}.log` |
| tests | **PASS** | `ℹ tests 2630 / suites 0 / pass 2630 / fail 0 / cancelled 0 / skipped 0 / todo 0`, `duration_ms 1011147.422` (≈16 min 51 s), `node --test --test-isolation=none tests/**/*.test.mjs` | `tests.{out,err}.log` (≈258 KB) |
| plan citations | **PASS** | `check-plan-citations: scope=full plan=H:\Repo\DSH-MyWork\.work\plan-v0.3 version=0.2.1-rc.5 commit=b830ec950`; 59 advisory line-refs (не enforced) | `plan.{out,err}.log` |
| ledgers | **PASS** | `ledger-sync: PASS (scope=repository-only; …)`; 56 карточек, status mismatches 0, plan↔index 0, derivability ok | `ledgers.{out,err}.log` |
| **Итог** | **`GATE_EXIT=0`** | все 7 шагов зелёные | `gate-check.log` |

## 3. Отдельные проверки совместимости (запущены мной вручную)

- **[C] `scripts/verify-dsh-compatibility.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.1-rc.5` → `DSH compatibility: PASS (pinned target implementation, 12 verdicts)`, exit 0**. Лог: `verify-dsh-compatibility.log`. Скрипт импортирует *реальную* реализацию admission из staging-checkout'а (`b830ec950f…`, tag `dsh-v0.2.1-rc.5`) и подтверждает: source-манифесты приняты **только** на `0.2.1-rc.5`, отвергнуты на `0.2.0-rc.2`, `0.2.1-rc.4`, `0.2.1`, `0.2.2-alpha.2`, `0.3.0` (`scripts/verify-dsh-compatibility.mjs:12-21`).
- **[C] Матрица admission для installed/source манифестов на обеих реализациях** — `admission-matrix.log` (см. `02-runtime-deployment.md` §3): installed controller на 0.2.0-rc.2 → DENY; installed web (range) → ACCEPT; source exact → ACCEPT только 0.2.1-rc.5, DENY на всех 0.2.2-*.
- **[C] `scripts/verify-dsh-build.mjs` не запускался**: это orphan-скрипт (нет npm-скрипта/CI/теста — `sub-06-version-pins.md` §3), требует чистый staging-checkout с полным build-artifact набором (`scripts/verify-dsh-build.mjs:12-23`); часть артефактов в staging может отсутствовать. Рекомендация — запускать его в cutover-процедуре, а не сейчас.

## 4. Сравнение с историей

- **[C]** Предыдущий зелёный полный прогон (09.11.2026, `t09-final3`, `.tmp/checks/34184`): **2630/2630**, exit 0, тестовая фаза ≈13.7 мин, весь гейт ≈18.5 мин. Текущий прогон: те же **2630/2630**, exit 0; тестовая фаза 16.85 мин, весь гейт ≈24 мин — медленнее (~+30%), но результат идентичен. `fingerprint`-сверка не входит в `check`; в истории кампании T09 полный прогон был с `fingerprint 553/553`.
- **[C]** Прогон выполнялся на HEAD `e990018` (docs-коммит поверх зелёной кампании) + untracked `.work/`/`.claude/` — продуктовый код тот же, что в историческом зелёном прогоне.

## 5. Что НЕ запущено (границы честности)

- **[C]** CI-джобы, требующие отсутствующих runtime'ов/сети: `node22-refusal` (нужен Node 22.19.0 — в системе нет), `profile` (gate P: `npm install -g @deepseek-ai/dsh@0.2.1-rc.5` + `verify-profile.mjs` против **живого** профиля — по границам W2 не запускаем), `beads-backend` (real-bd; в текущем `check` его тесты могли попасть в общий прогон, но отдельный CI-джоб не воспроизводился).
- **[C]** Не проверялись: cutover-репетиция, `pnpm run verify:profile`, `pack:local` от HEAD (tarball'ы в `.tmp/pack` — от 09.11), GUI-smoke живого сервера (401 без токена), E2E на живом DSH 0.2.1-rc.5 (нужен работающий CLI/профиль).
- **[C]** Тестовый прогон сам по себе использует TEMP вне репозитория (иначе real-bd фикстуры находят repo `.beads`); это соблюдено, но означает, что воспроизведение гейта требует той же настройки.
- **[G]** Полный `check` не проверяет сам факт «MyWork монтируется в живом DSH» — это делает только CI gate P (`verify-profile.mjs`) и `smoke` на изолированном home (smoke — да, прошёл, но это не живой профиль).

## 6. Вердикт

**[C]** Код на HEAD **проходит собственный полный канонический гейт** (2630/2630, exit 0) при корректном pinned-Node 24.22.1 и TEMP вне репозитория. **Реальный блокер — не код, а среда запуска** (`node` по умолчанию v26.13.0) и **версионная политика** (exact-пин 0.2.1-rc.5 отсекает 0.2.2 — см. §3 и `05-fragility-rank.md` #1).
