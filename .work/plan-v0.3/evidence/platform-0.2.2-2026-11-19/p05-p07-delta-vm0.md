# V-M0 delta fixes — master-plan range markers, citation rule, evidence corrections

- **Срез:** E0-fix, board `task-24` (delta по findings независимой верификации M0: [m0-review.md](verification/m0-review.md)
  §3.2 MINOR, §3.3 MINOR, §3.5 NIT).
- **Исполнитель:** m0-target. **База:** repo `stage5/board-surface`, HEAD `de568f21a3b767348c398ea9b5d22e20ea2fce25`
  (M0-коммиты 838ee9e + de568f2); pinned Node v24.22.1.
- **Статус:** `READY_FOR_REVIEW`.
- **Diff:** `scripts/check-plan-citations.mjs` +20, `tests/plan-citations-gate.test.mjs` +29 (13 tests),
  `01-MASTER-PLAN.md` 6 строк (3 добавленных маркера), `10-DECISIONS.md` 1 строка (маркер),
  `29-PLATFORM-…md` строка 41 (маркер) + `R29-REV-2`; все правки документов — **только дописанные в конец строк
  пометки**, факты не переписаны. Полные логи: [p05-p07-delta-vm0.log](p05-p07-delta-vm0.log).

## 1. MINOR §3.2 — retired range `<0.3.0-0` в активном master plan + слепое пятно гейта

### Правило гейта расширено

`scripts/check-plan-citations.mjs`: рядом с `SUPERSEDED_RANGE = '>=0.1.7-rc.2 <0.2.0'` добавлен
`RETIRED_RANGE = '>=0.1.7-rc.2 <0.3.0-0'` (диапазон, который заменил старый 2026-10-03 и сам выведен из
употребления решением D-02 кампании 29). Новое правило `retired-range-unmarked`: retired range в plan-корпусе,
README или манифестах — finding, если строка не historical (тот же `HISTORICAL_MARKERS` + сравнительные таблицы;
исторические артефакты исключены). Обновлена шапка-докстринг. Лексический список маркеров **не расширялся**
(по решению Lead).

Dated-класс historical расширен только обоснованными записями: `/^adr[\\/]/` (append-only ADR-записи решений) и
`02-PLATFORM-DELTA-0.2.0-rc.2.md` (датированная дельта прошлой цели); текущая дельта `02-PLATFORM-DELTA-0.2.2-rc.5.md`
и master plan остаются **активными** и требуют маркеров. Гейт-зубы: `10-DECISIONS.md` целиком historical-классом
**не** помечен (по решению Lead — сохраняем зубы для будущих активных claim'ов).

### Добавлены маркеры (additive, в конец строк)

| Файл:строка | Маркер (текст дописан в конец строки) |
|---|---|
| `.work/plan-v0.3/01-MASTER-PLAN.md:125` | ` _(историческое состояние на 2026-10-03; диапазон выведен из употребления решением D-02 кампании 29 — актуальный диапазон в 02-PLATFORM-DELTA-0.2.2-rc.5.md)_` |
| `.work/plan-v0.3/01-MASTER-PLAN.md:193` | то же |
| `.work/plan-v0.3/01-MASTER-PLAN.md:292` | то же |
| `.work/plan-v0.3/29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md:41` | ` _(историческое состояние на 2026-11-19; диапазон выведен из употребления — актуальный SUPPORTED_RANGE в scripts/dsh-target.mjs / 02-PLATFORM-DELTA-0.2.2-rc.5.md)_` + запись **R29-REV-2** в §13 «Ревизии (append-only)» |
| `.work/plan-v0.3/10-DECISIONS.md:1870` | ` _(историческое состояние на 2026-10-03; диапазон выведен из употребления решением D-02 кампании 29 — актуальный диапазон в scripts/dsh-target.mjs)_` |

`29:41` и `10-DECISIONS:1870` — дополнительные попадания расширенного правила (вне исходного V-M0-скоупа);
аннотированы только по явному решению Lead (B+B, scope extension), файлы целиком historical-классом не помечены.

### Тесты (новый класс)

`tests/plan-citations-gate.test.mjs` (+2, всего **13**): unmarked `<0.3.0-0` в активном документе →
`retired-range-unmarked` + exit 1; та же строка с historical-маркером → exit 0 PASS. Фикстура — свой synthetic
`dsh-target.mjs` (значения не следуют за реальным пином, как в P-05).

## 2. MINOR §3.3 — коррекция grep-claim (append-only)

В [p05-p07-docs.md](p05-p07-docs.md) добавлен раздел «9. V-M0 corrections (append-only)» (исходные §3/§10 не
удалялись): утверждение «`git grep 'единственная целевая'` → пусто (весь репозиторий)» было верно только на момент
среза (campaign-файлы были untracked). На HEAD `de568f2` repo-wide grep находит `29-…:281` (текст требования),
`tests/dsh-target.test.mjs:81` (негативная assert-строка) и evidence; фактический критерий M0 — README-специфичный:
`git grep -n 'единственная целевая' -- README.md` → **exit 1 (пусто)**, `node --test tests/dsh-target.test.mjs` →
**exit 0, 4/4**.

## 3. NIT §3.5 — единичные утверждения без лога (append-only пометки)

Дописано по одной строке-коррекции в концы evidence-файлов (исходный текст сохранён):
- [p01-target.md](p01-target.md): mutation probe — **single-run, log not preserved** (в памяти; воспроизведено V-M0).
- [p02-manifests.md](p02-manifests.md): `team_task_get → completed rev3` — **single-run, log not preserved** (board
  менялся; лог не сохранялся).
- [p04-ci.md](p04-ci.md): YAML-parse (`yaml@2.9.0`) — **single-run, log not preserved** в evidence-каталоге.

## 4. Команды, exit codes, мутации

| # | Команда | Exit | Наблюдение |
|---|---|---|---|
| 1 | `node --test tests/plan-citations-gate.test.mjs` | **0** | **13/13 pass** (новый класс retired-range) |
| 2 | `node scripts/check-plan-citations.mjs` — **до** маркеров (RED-фаза расширенного правила) | **1** | **3 findings / 0 control failures**: `retired-range-unmarked` на `01-MASTER-PLAN.md:292`, `10-DECISIONS.md:1870`, `29-…md:41` → затем аннотированы |
| 3 | `node scripts/check-plan-citations.mjs` — **после** маркеров | **0** | `scope=full target=repository` — **PASS** |
| 4 | `node scripts/check-plan-citations.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` | **0** | `version=0.2.2-rc.5 commit=9c2670d3b target=checkout` — **PASS** (0 findings / 0 control failures) |
| M1 | снять маркер с `01-MASTER-PLAN.md` (на копии с restore) | **1** | `retired-range-unmarked: 01-MASTER-PLAN.md:292`; restore → SHA256 совпал, gate **0** |
| M2 | снять маркер с `29-…md:41` | **1** | `retired-range-unmarked: 29-…md:41`; restore → SHA256 совпал, gate **0** |
| M3 | снять маркер с `10-DECISIONS.md:1870` | **1** | `retired-range-unmarked: 10-DECISIONS.md:1870`; restore → SHA256 совпал, gate **0** |
| 5 | финальные gates repo+checkout после всех restore | **0** / **0** | оба PASS |
| 6 | `node --test tests/dsh-target.test.mjs` | **0** | 4/4 (README-assert P-01 остаётся зелёным) |
| 7 | `git diff --check` | **0** | whitespace-ошибок нет |

Мутации — real-tree со SHA256-проверенным restore (бэкапы в `.tmp/vm0fix/`); логи дают именованный finding и
`FAIL (1 findings, 0 control failures)` на каждую.

## 5. Границы

- Требование Lead «B+B» соблюдено: `HISTORICAL_MARKERS` **не расширялся**; `10-DECISIONS.md` и master plan
  **не** переведены целиком в historical-класс.
- Все правки документов additive-only: `git diff -U0` показывает для master plan/10-DECISIONS однострочные
  замены исходной строки её копией с дописанным маркером; для plan 29 — дописанный маркер на :41 и новый пункт
  `R29-REV-2` в §13 (см. лог). Удалений текста/переформулировок нет.
- Чужие evidence-правки в дереве (`m0-summary.md`, `p03-p04-delta-vm0.*` и др.) — не мои, не трогал.
- Коммитов/push нет. Полный `pnpm run check` — P-15 (Lead); P-18 не начинался (ждёт M1 gate/P-13).

## 6. Не проверено

- Поведение гейта на будущих больших переписываниях corpus не моделировалось; лексическое правило остаётся
  line-scoped (как и прежние).
- `--dsh-checkout` прогнан на P-09-checkout (read-only); install/boot — вне этого среза.
