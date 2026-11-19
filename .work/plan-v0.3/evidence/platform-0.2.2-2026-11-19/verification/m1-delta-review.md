# V-M1-delta — проверка исправлений после независимого ревью

**Кампания:** 29 / M1 closeout (P-13…P-16). **Репозиторий:** `H:\Repo\DSH-MyWork`, ветка `stage5/board-surface`.
**HEAD:** `a9d4776` (fix-коммит) поверх `d03f21d` (docs V-M1) / `62187cf` (P-15 gate). **Target:** `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` @ `9c2670d3bc`.
**Дата:** 2026-11-20, ~01:50–02:35 +05:00. **Режим:** verify-fixes, read-only по продукту; записи — только этот файл и gitignored `.tmp/m1-delta/`.
**Env (проверенная форма):** pinned Node `C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe` (v24.22.1) первым в `PATH`; `.tmp/pnpm-launch` (cmd-шим) в `PATH`; `$env:npm_execpath` = `H:\.pnpm-store\v11\links\@\pnpm\12.4.2\f6c04c51569ad17329595648978a95bb61c85b87174d5701d9eef91259f69e26\node_modules\pnpm\bin\pnpm.mjs`; `TEMP/TMP=C:\Users\Dmitry\AppData\Local\Temp`.
**Вход:** `verification/m1-review.md` (PASS WITH FINDINGS: 0 BLOCKER / 1 MAJOR / 1 MINOR / 5 NIT) + `p13-preflight.md` §7 + `git show a9d4776`.

---

## 1. Вердикт

**FIXES VERIFIED.** Все 7 находок V-M1 (§3.1 MAJOR, §3.2 MINOR, §3.3–§3.7 NIT) закрыты и проверены по источнику/мутации; обе обязательные P-16-мутации теперь RED с именованными падениями (A: 89/90, exit 1; B: 26/28, exit 1) и восстанавливаются до байт-идентичных сборок. Дельта внесла 2 новых NIT-дефекта (счётчик NIT в §7 и незакреплённое «owns it with ctx.effect»), BLOCKER/MAJOR не внесено.

---

## 2. Проверенные команды

Порядок: сначала чистый baseline-билд (доказательство детерминизма сборки), затем мутации. `*>` — полный лог в `.tmp/m1-delta/`.

| # | Команда | Exit | Наблюдение |
|---|---|---|---|
| 1 | `node <pnpm.mjs> --filter @dsh-mywork/web --filter @dsh-mywork/controller run build` (чистое дерево) | **0** | `lib/index.js` `482D00C8…CB61A`, `lib/client.js` `ECF81C85…7A83`, controller `lib/index.js` `3544C10E…8C9A` — **совпали с артефактами на диске и с числами p13 §7.5** (сборка детерминирована) `*baseline-build.log` |
| 2 | `node --test tests/preflight.test.mjs` (baseline) | **0** | **28/28 pass**, 0 fail/skip (подтверждает §7.5 row 3) `*baseline-preflight.log` |
| 3 | **Мутация A:** `selfCheck.start()` → `void selfCheck` в `packages/web/src/client/index.ts`; `--filter @dsh-mywork/web run build`; `node --test tests/preflight.test.mjs tests/web-board.test.mjs tests/web-attention.test.mjs` | build **0** / tests **1** | **90 tests / 89 pass / 1 fail**: `✖ apply() creates the capability probe, starts it and owns it with ctx.effect` `*A-build.log`, `*A-tests.log` |
| 4 | Restore A (`Copy-Item` из бэкапа) + web build + `git diff` + SHA | **0** | src SHA `68E874F7…863882` = backup = pre-mutation; `git diff` пуст; `lib/index.js` `482D00C8…`, `lib/client.js` `ECF81C85…` — **байт-идентичны** baseline; повтор 28/28, exit 0 |
| 5 | **Мутация B:** убрать `'sessionController'` из `HOST_REQUIRED_SERVICES` (`packages/controller/src/index.ts:1722`); `--filter @dsh-mywork/controller run build`; `node --test tests/preflight.test.mjs` | build **0** / tests **1** | **28 tests / 26 pass / 2 fail**: `✖ reports a tested host as ready and shares the target evidence`, `✖ a missing sessionController alone is named in the refusal code (V-M1 MINOR 3.2)` `*B-build.log`, `*B-tests.log` |
| 6 | Restore B + controller build + `git diff` + SHA | **0** | src SHA `47FB4A30…97E5A8` = backup = pre-mutation; `git diff` пуст; `lib/index.js` `3544C10E…8C9A` — **байт-идентичен** baseline; повтор 28/28, exit 0 |
| 7 | **Мутация C (NIT 3.7):** удалить `...(typeof event.time === 'number' ? { time: event.time } : {})` из `readDshSession`; controller build; `node --test --test-name-pattern="event.time" tests/preflight.test.mjs` | build **0** / tests **1** | 1/1 fail: `✖ preserves event.time through the 0.2.2 fallback and tolerates its absence (V-M1 NIT 3.7)`; restore: src `0769DB16…53E92`, `lib` байт-идентичен, 1/1 pass `*C-tests.log` |
| 8 | **Мутация D (проба зубов guard'а):** `ctx.effect(() => { selfCheck.start(); return () => selfCheck.stop() })` → `selfCheck.start(); ctx.effect(() => () => selfCheck.stop())`; `node --test --test-name-pattern="client plugin mount" tests/preflight.test.mjs` | **0 (!)** | 2/2 pass — guard **не** замечает потерю effect-owner'а (Finding D1) `*D-tests.log` |
| 9 | `node --test --test-concurrency=1 tests/preflight.test.mjs tests/boundaries.test.mjs` | **0** | **60/60 pass**, 0 fail/skip/todo (28 + 32) `*suite-1.log` |
| 10 | `node --test --test-concurrency=1 tests/dsh-target.test.mjs tests/dsh-gates-wiring.test.mjs tests/ci-pins.test.mjs tests/cordis-pins.test.mjs tests/host-contract-shape.test.mjs tests/plan-citations-gate.test.mjs` | **0** | **55/55 pass**, 0 fail/skip/todo `*suite-2.log` |
| 11 | `node --test --test-concurrency=1 tests/web-board.test.mjs tests/web-attention.test.mjs tests/web-locales.test.mjs` | **0** | **67/67 pass**, 0 fail/skip/todo `*suite-3.log` |
| 12 | `node <pnpm.mjs> --filter @dsh-mywork/controller --filter @dsh-mywork/web run typecheck` | **0** | `tsc --noEmit` чисто по обоим (4.4 s) — `time?: number` типы не сломал `*typecheck.log` |
| 13 | SHA/наличие evidence-логов: `p15-gate.log`, `p15-gate-attempt3-failed.log`, `attempt4-failed.log`; `Test-Path` удалённых | — | `p15-gate.log` `D45BA86E…`, `attempt3-failed` `2836B1F6…` — **записанные в §7.4 хеши совпадают**; `attempt3.log`/`attempt4.log` отсутствуют на диске и в индексе (`git ls-files` пуст) |
| 14 | `GATE_DURATION_S` в `p15-gate.log:3243` и в `p15-gate.md:6` | — | лог `1390.6`; шапка `1390.6` — NIT 3.4 закрыт (было 1390.7) |
| 15 | Анкоры в target `9c2670d3bc`: `session-query/src/index.ts`, `observation.ts`; `SessionEvent` | — | `observeSession(` на `index.ts:140`; `SessionObservation` на `observation.ts:17-41`; `SessionObservationOptions` на `:44-49`; `SessionEvent.time` обязателен (`packages/core/session/src/types.ts:506`) — NIT 3.6 и предпосылка 3.7 подтверждены |
| 16 | `git show a9d4776 --stat` / `--name-only` | — | ровно 5 файлов: `p13-preflight.md`, `p15-gate.md`, `p15-gate-attempt4.log` (del), `dsh-session.ts`, `tests/preflight.test.mjs`; board/ledger/`m1-review.md`/CI/скрипты не тронуты |
| 17 | Финал: `git status --porcelain`, SHA всех мутированных файлов | — | tracked-изменений **0**; untracked — только pre-existing owner-dirs (`.claude/` + 5 старых evidence-каталогов) |

---

## 3. Находки V-M1 → статус

| Finding | Статус | Доказательство |
|---|---|---|
| §3.1 MAJOR — boot self-check не закреплён; мутация P-16 зелёная | **VERIFIED** | Мутация A: exit **1**, named `apply() creates the capability probe, starts it and owns it with ctx.effect` (89/90); поведение `createBoardBootSelfCheck` (401/degraded/timeout/stopped) — существующие тесты в том же файле; источник `tests/preflight.test.mjs:398-423` |
| §3.2 MINOR — required-set итерирует тот же экспорт | **VERIFIED** | `assert.deepEqual([...HOST_REQUIRED_SERVICES], ['sessionController','agents','commands','webServer','connection'])` (`tests/preflight.test.mjs:258`) + отдельный кейс missing-`sessionController` с `refusalCode` и `runtime-refusal:session-service-missing` (`:288-296`); мутация B: exit **1**, 26/28, оба named |
| §3.3 NIT — дубликаты `p15-gate-attempt4.log` / `attempt3.log` | **VERIFIED** | `attempt4.log` удалён коммитом (tracked, `git ls-files` пуст), `attempt3.log` (untracked) отсутствует на диске; `-failed`-логи и `p15-gate.log` целы; хеши `D45BA86E…`/`2836B1F6…` воспроизводятся; §3 `p15-gate.md` ссылается только на оставшиеся файлы |
| §3.4 NIT — duration 1390.7 vs лог 1390.6 | **VERIFIED** | `p15-gate.md:6` = `1390.6` = `p15-gate.log:3243` |
| §3.5 NIT — «23/23» устарел | **VERIFIED** | `p13-preflight.md:15` содержит пометку «на момент §1; после §6 и §7 файл даёт 28/28»; фактический прогон — **28/28** (row 2/6 выше); число верное (23+1 §6 +4 §7) |
| §3.6 NIT — неверные анкоры `observeSession` | **VERIFIED** | `p13-preflight.md:26` = метод `index.ts:140`, тип `observation.ts:17-41`, опции `:44-49` — все три сверены в target-чекауте |
| §3.7 NIT — fallback теряет `event.time` | **VERIFIED** | `DshInspectedEvent.time?: number` + spread в материализации (`dsh-session.ts:218`, `:442`); мутация C: exit **1**, named; тест держит и наличие (`time:42`), и отсутствие (не изобретает); `assert` — strict, так что «tolerated when absent» не вакуумный |

---

## 4. Мутации: что именно доказано

| Мутация | Файл:строка | RED? | Восстановление |
|---|---|---|---|
| A. `selfCheck.start()` → `void selfCheck` | `packages/web/src/client/index.ts:277` | **да**, exit 1, 1 named | src SHA `68E874F7…`=backup; `git diff` 0; web `lib` оба файла байт-идентичны baseline; 28/28 |
| B. убрать `'sessionController'` | `packages/controller/src/index.ts:1722` | **да**, exit 1, 2 named | src SHA `47FB4A30…`=backup; `git diff` 0; controller `lib` `3544C10E…` идентичен; 28/28 |
| C. убрать spread `time` | `packages/controller/src/dsh-session.ts:442` | **да**, exit 1, 1 named | src SHA `0769DB16…`=backup; `git diff` 0; `lib` идентичен; 1/1 |
| D. start() вне `ctx.effect` | `packages/web/src/client/index.ts:276-279` | **нет** (2/2 pass) | src SHA `68E874F7…`; `git diff` 0 |

Все бэкапы и baseline-копии — `.tmp/m1-delta/*.baseline`; ни один продуктовый файл не остался изменённым.

---

## 5. Новые дефекты, внесённые фиксами

### D1 NIT — guard заявляет `ctx.effect`-ownership, но не проверяет его

`tests/preflight.test.mjs:407` — тест называется `apply() creates the capability probe, starts it and owns it with ctx.effect`, а `p13-preflight.md:90` говорит, что тело `apply()` «asserted to contain … `selfCheck.stop()` (owned by `ctx.effect`)». Фактически проверяются только тексты `selfCheck.start()`, `selfCheck.stop()`, `createBoardBootSelfCheck(probeBoardSnapshot`, отсутствие `void selfCheck` и `console.error`/`board boot self-check`; ни одного `assert.match(applyBody, /ctx\.effect/)` нет.
**Почему важно.** Мутация D вынесла `start()` из effect-owner'а и оставила сьют зелёным (2/2, exit 0). Регрессия реальна по смыслу: при reapply эффекта probe больше не перезапускается, а старт происходит вне жизненного цикла плагина. Обязательная P-16-форма при этом ловится, поэтому — NIT, не MAJOR.
**Минимальный фикс.** Одна строка: `assert.match(applyBody, /ctx\.effect\(\(\) => \{[\s\S]*selfCheck\.start\(\)/)` (или эквивалент с `ctx.effect` рядом со `start`) и уточнить формулировку в §7.1.

### D2 NIT — счёт NIT в §7 неверен

`p13-preflight.md:85`: «V-M1: 0 BLOCKER / 1 MAJOR / 1 MINOR / **4 NIT**», тогда как ревью дало **5 NIT** (§3.3–§3.7), и сам §7 закрывает 5: §7.3 — §3.7, §7.4 — §3.3–§3.6. Внутреннее противоречие внутри нового абзаца.
**Фикс.** «5 NIT».

### D3 NIT — «Lead-approved alternative» недоказуем в репозитории

`p13-preflight.md:89` ссылается на «Lead-approved alternative in task-37», `p15-gate.md:54` — на task-37; файла/отчёта task-37 в репозитории нет (`.work/reports/*37*` — 0, упоминания только в этих двух строках). Сама альтернатива (source-guard) прямо разрешена минимальным фиксом ревью §3.1(1) («либо source-guard в духе D-1»), поэтому это не отклонение, а невоспроизводимое утверждение об approval.
**Фикс.** Либо приложить task-37 (отчёт/ссылку), либо убрать «Lead-approved» и сослаться на §3.1(1) ревью.

### Наблюдение (не дефект дельты)
Source-guard читает `packages/web/src/client/index.ts`, а не собранный `lib/client.js`: регрессия бандлера/сборки (start выпал из артефакта при неизменном исходнике) останется зелёной. Это осознанная цена выбранной альтернативы (клиент — `__ModuleLoader__`), зафиксирована здесь как остаточный риск, не как находка.

---

## 6. Что осталось непроверенным и почему

1. **`p13-preflight.md` §7.5 row 8 — «298/298 pass»** (preflight + boundaries + все `web-*` + 5 attention-сьютов, `--test-concurrency=1`): не воспроизводил полностью, вне моего ограниченного набора. Мои частичные прогоны (60/60, 67/67) с ним согласуются; attention-сьюты не запускал.
2. **Полный гейт `pnpm run check` (2707 тестов, 23+ мин)** — явно вне области задачи.
3. **`D1`-окружение `ctx.effect`** на живом Cordis-профиле не поднимал (read-only субъект; live profile не трогался).
4. **Поведение смоука/доктора на 0.2.2** в этой дельте не менялось и не перепроверялось (продуктовое изменение — только аддитивное optional-поле).
5. **task-37 отчёт** — в репозитории отсутствует (см. D3).

---

## 7. Гигиена

- `git status --porcelain`: tracked-dirty **0**; untracked — только pre-existing owner-dirs. Мутационные бэкапы/логи — в gitignored `.tmp/m1-delta/` (`git check-ignore` подтверждает).
- Board/ledger/`.work` дошборды, live DSH profile, `verification/m1-review.md` — не изменялись.
- Сборки после restore: web `482D00C8…`/`ECF81C85…`, controller `3544C10E…` — байт-идентичны чистому baseline-билду строки 1.
