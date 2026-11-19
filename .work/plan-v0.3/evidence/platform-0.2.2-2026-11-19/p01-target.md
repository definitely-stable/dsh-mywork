# P-01 — единый источник цели `scripts/dsh-target.mjs`

- **Кампания:** 29 (DSH 0.2.2-rc.5), срез **E0/M0**, задача **P-01**.
- **Дата:** 2026-11-19 ~22:45 +05 (Asia/Yekaterinburg). **Исполнитель:** Lead.
- **База:** ветка `stage5/board-surface`, HEAD `e990018`; продуктовый код до среза не менялся.
- **Статус:** `READY_FOR_REVIEW` (enforcement-часть намеренно RED до P-02/P-04/P-06; зелёный гейт — M0 close, task-12).

## Что сделано

Создан единственный источник цели (E-01) — `scripts/dsh-target.mjs`:

| Константа | Значение | Решение |
|---|---|---|
| `TARGET_VERSION` | `0.2.2-rc.5` | D-01=A |
| `TARGET_COMMIT` | `9c2670d3bce5275e0d1610272958121af87787bb` | D-01 (полный 40-hex SHA) |
| `TARGET_TAG` | `dsh-v0.2.2-rc.5` | D-01 |
| `SUPPORTED_RANGE` | `^0.2.2-rc.5` (derived from TARGET_VERSION) | D-02=A |
| `TESTED_VERSIONS` | `['0.2.2-rc.5']` | D-02 (runtime evidence set) |
| `ADMITTED_UNTESTED` | `['0.2.2-rc.6','0.2.3-rc.1','0.2.3']` — примеры класса, не цель | D-02/R-2 |
| `RUNTIME_REFUSED` | `0.2.0-rc.2, 0.2.1-rc.4, 0.2.1-rc.5, 0.2.1, 0.2.2-alpha.2, 0.2.2-rc.1, 0.3.0` | negative controls не сокращены |
| `NODE_VERSION` | `24.22.1` | D-06=A |
| `CLI_PIN` | `@deepseek-ai/dsh@0.2.2-rc.5` (exact только CI/staging) | D-02 |
| `BASELINE_VERSION/COMMIT` | `0.2.1-rc.5` / `b830ec950f…` — историческая база, read-only | D-07 |

Создан enforcement-тест `tests/dsh-target.test.mjs` — исполняемая спецификация для P-02 (манифесты), P-04 (CI),
P-06 (README): манифесты несут `engines.dsh === SUPPORTED_RANGE`, peer `@deepseek-ai/dsh` тот же, nested
`dsh.engines` отсутствует; CI пиннит `CLI_PIN` и не содержит других `@deepseek-ai/dsh@X`; README называет цель и
диапазон и не содержит вышедшего из употребления claim «единственная целевая».

## Проверенные команды и результаты

| Команда | Exit | Наблюдение |
|---|---|---|
| `& $PINNED_NODE --test tests/dsh-target.test.mjs` (полный лог — `p01-target.log`) | **1** | `tests 4 / pass 1 / fail 3 / skipped 0`. Зелёный: константы. Красные **по дизайну** (RED-first): манифесты (`controller: engines.dsh` actual `0.2.1-rc.5`, expected `^0.2.2-rc.5`), CI (`must install @deepseek-ai/dsh@0.2.2-rc.5`), README (`must name 0.2.2-rc.5`). Это ожидаемые падения до P-02/P-04/P-06 — тест не ослаблялся |
| Первый прогон (до фикса импорта `BASELINE_VERSION`) | 1 | `ReferenceError: BASELINE_VERSION is not defined` — дефект теста, исправлен импортом; относится к самопроверке, не к продукту |
| Mutation-probe (in-memory копия манифеста: `m.engines.dsh='0.2.1-rc.5'`, сверка с `SUPPORTED_RANGE`) | 0 | `MUTATION_CAUGHT: Expected values to be strictly equal` — проверка ловит возврат старого пина; сам файл `packages/controller/package.json` не редактировался (владелец — P-02) |

Окружение команд: pinned Node `C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe`
(v24.22.1), `TEMP/TMP=C:\Users\Dmitry\AppData\Local\Temp`. Полный лог — `p01-target.log`.

## Красная зона и границы (что НЕ проверено)

1. **Зелёный enforcement — не в этом срезе:** тест станет полностью зелёным только после P-02 (манифесты),
   P-04 (CI), P-06 (README); проверка — обязательный пункт **M0 close** (task-12) и P-16. Ослаблять assertions
   под красный прогон запрещено.
2. **Внешняя сверка SHA** (`TARGET_COMMIT` против реального checkout) здесь не выполняется — это P-03
   (`verify-dsh-build/compatibility --dsh-checkout`) и P-09; константа — декларация, доказательство даёт гейт.
3. Runtime/CI-прогоны не выполнялись: срез source-level; полный гейт — P-15, CI — P-04.
4. `ADMITTED_UNTESTED` — политика диапазона (примеры будущих версий), **не** evidence: для любой из них нужен
   новый прогон P-10 (R-2).

## Файлы

- `scripts/dsh-target.mjs` (new)
- `tests/dsh-target.test.mjs` (new)
- evidence: `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/p01-target.md`, `p01-target.log`

## Статус

`READY_FOR_REVIEW` — источник цели и его enforcement-спецификация созданы; enforcement-часть RED по дизайну до
закрытия P-02/P-04/P-06. Приёмка — за владельцем; независимое ревью — в V-M0.
> **V-M0 NIT-коррекция (append-only, 2026-11-19):** утверждение о mutation probe (:36) — **single-run, log not preserved**: probe выполнялся в памяти, команда/лог не сохранялись; воспроизводимость независимо подтверждена V-M0 (§3.5).
