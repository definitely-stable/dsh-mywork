# P-05 + P-06 + P-07 — citation-гейт под цель 0.2.2, delta-документ, статус-доки, стейл-комментарии

- **Срез:** E0/M0, board `task-5`; план [29](../../29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md) §7 P-05/P-06/P-07.
- **Исполнитель:** m0-target (один writer на свои файлы, L-05; plan 29 — только additive-пометки по явному разрешению Lead, см. §5).
- **База:** repo `H:\Repo\DSH-MyWork`, ветка `stage5/board-surface`, HEAD `e990018da232e1dd7f543604a527638e8a52fc64` (не двигался).
- **Env:** pinned Node v24.22.1 (L-03); `--dsh-checkout` — P-09-checkout `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` (HEAD `9c2670d3bce5275e0d1610272958121af87787bb`, `package.json` version `0.2.2-rc.5`), **read-only**.
- **Статус:** `READY_FOR_REVIEW` (не PASS; приёмка — Lead/owner).
- **Логи (полные):** [p05-p07-docs.log](p05-p07-docs.log) — все прогоны ниже с маркерами секций.

## 1. Dependency gate

| Проверка | Наблюдение |
|---|---|
| P-01 (`scripts/dsh-target.mjs` + `tests/dsh-target.test.mjs`) | board task-1 completed; константы прочитаны: `TARGET_VERSION='0.2.2-rc.5'`, `TARGET_COMMIT='9c2670d3…'`, `SUPPORTED_RANGE='^0.2.2-rc.5'`, `BASELINE_VERSION='0.2.1-rc.5'`, `DELTA_DOC='.work/plan-v0.3/02-PLATFORM-DELTA-0.2.2-rc.5.md'` |
| P-02 (task-3) | completed; манифесты/версии зелёные (evidence `p02-manifests.md`), `tests/dsh-target.test.mjs` манифест-часть уже была зелёной |
| P-09 checkout для `--dsh-checkout` | присутствует: HEAD = целевой commit, version = `0.2.2-rc.5` (гейт читает только `package.json` + `git rev-parse HEAD`, ничего не пишет) |
| Чужой scope | `ci.yml` (P-04), root `package.json` (P-03), `scripts/verify-*.mjs` (P-03), `scripts/pack.mjs` (P-18), `tests/dsh-gates-wiring.test.mjs` (P-03) — не трогал |

## 2. P-05 — citation-гейт на единый источник + новый delta-документ

### 2.1 Что изменено в `scripts/check-plan-citations.mjs`

- **Цель/commit/delta из `scripts/dsh-target.mjs` (E-01):** `CURRENT_COMMIT = TARGET_COMMIT.slice(0, 9)` (`9c2670d3b`),
  `CURRENT_VERSION_FALLBACK = TARGET_VERSION`; positive-control ищет `basename(DELTA_DOC)` =
  `02-PLATFORM-DELTA-0.2.2-rc.5.md` вместо литерала старой дельты.
- **Новое правило retired-target:** `BASELINE_VERSION`/`BASELINE_COMMIT` (`0.2.1-rc.5`/`b830ec950`) в активном
  документе — `retired-version-unmarked`/`retired-commit-unmarked`, если строка не говорит, что это
  историческая/прежняя база (тот же лексический `HISTORICAL_MARKERS` + сравнительные таблицы).
- **Historical-класс расширен:** помимо `evidence/**` и `90–93`, историческими записями признаны
  `02-PLATFORM-DELTA-0.2.1-rc.5.md` (дельта снятой цели) и плановые документы закрытых кампаний `20–28-*.md`.
  Активными остаются план 29 и `01-MASTER-PLAN.md`.
- **`target=` в вердикте:** без `--dsh-checkout` печатается
  `version=… commit=… target=repository` и явная строка «positive controls are repository-scoped, not
  runtime-verified»; с checkout — `target=checkout` и version/commit берутся из дерева (fail-closed поведение
  сохранено: нечитаемый/некорневой checkout — exit 2). Это снимает «самореферентность» из W2 sub-06 §3 без
  ослабления positive controls. В `--json` добавлено поле `targetSource`.
- Обновлена шапка-докстринг (правила 1–5, usage с `dsh-0.2.2-rc.5`).

### 2.2 Тесты `tests/plan-citations-gate.test.mjs` (RED-first)

Старый механизм подмены `CURRENT_COMMIT`/`CURRENT_VERSION_FALLBACK` регулярками по тексту гейта заменён:
фикстура пишет **свой synthetic `scripts/dsh-target.mjs`** (`TARGET_VERSION='0.0.0-test'`,
`TARGET_COMMIT='aaaa…'`, `BASELINE_*` синтетические), поэтому ассерты не следуют за реальным пином
(`[H]`-требование sub-06 §6 сохранено). Новые классы:

1. `target=repository` явно печатается (и в repository-only, и в full scope);
2. `--dsh-checkout` перекрывает цель: `target=checkout`, version/commit из checkout;
3. сдвиг HEAD checkout'а ломает positive control (гейт следует за деревом, не за константами);
4. unmarked retired version+commit в активном документе → 2 findings, exit 1;
5. тот же retired-цитата с historical-маркером → PASS;
6. прежние 7 поведенческих тестов (repository-only, README, fail-closed `--plan-dir`, full scope, delta
   version control, stale-range в корпусе и манифестах) сохранены.

- **RED:** `node --test tests/plan-citations-gate.test.mjs` до имплементации гейта → **exit 1, 11 tests: 3 pass / 8 fail** (`red-p05-tests.log`).
- **GREEN:** после имплементации → **exit 0, 11/11** (`green-p05-tests1.log`; финальный прогон — в §6).

### 2.3 Новый `.work/plan-v0.3/02-PLATFORM-DELTA-0.2.2-rc.5.md`

Создан из [W1 REPORT](../../../analysis/2026-11-19/platform-delta/REPORT.md), W1 `INDEX.md` и его срезов
`01-upgrade-guides`…`07-capabilities-new` + W2 §3; структура: цель/историческая база → канонические
upgrade-guides → BREAKS → CHANGES-SEMANTICS → NO-CHANGE → persistence/rollback → обязательства кампании 29 →
«что не доказывает». Все утверждения с анкорами W1 (`§`, `INDEX #N`, `v21:`/`v22:`), ничего не выдумано.
Документ называет `9c2670d3` и `0.2.2-rc.5` → проходит positive control.

## 3. P-06 — README: статус платформы live/staging/target + диапазон

`README.md`, раздел «Требования»:
- пункт DSH «`0.2.1-rc.5` — единственная целевая версия…» **удалён**; вместо него — блок
  **«Статус платформы DSH»**: таблица `target` (`0.2.2-rc.5`, tag/commit; диапазон `^0.2.2-rc.5` в
  engines.dsh/peer, exact CLI-пин CI) / `staging` (`0.2.2-rc.5`, отдельный checkout, не production-приёмка) /
  `live` (`0.2.0-rc.2`, исторический; **live не является рабочим MyWork до cutover** — controller
  пропускается admission'ом).
- Явно сказано, что единый источник цели — `scripts/dsh-target.mjs`, а historical-база `0.2.1-rc.5` заменена
  кампанией; ссылки на migration ledger, план 29 и новую дельту. Node-claim (строка 421) **не менялся**.
- **P-01 README-assert зелёный:** `tests/dsh-target.test.mjs` — «P-01 README names the target and the range,
  not the retired single-version claim» pass (в §6: 35/35, включая `peer-gate` README Node-assert).
- `git grep 'единственная целевая'` → **пусто** (весь репозиторий).

Плюс pointers:
- `.work/plan-v0.3/README.md`: в шапку кампании добавлена ссылка на новый delta-документ; строка статуса
  (датированная 2026-10-03) помечена как историческое состояние с указанием актуальной политики.
- `.work/analysis/2026-11-19/INDEX.md`: под тегами W1 добавлен pointer на `02-PLATFORM-DELTA-0.2.2-rc.5.md`
  (positive control citation-гейта).

## 4. P-07 — устаревшие комментарии/источники правды

- **`pnpm-workspace.yaml`:** удалено утверждение «The declared range was revised on 2026-10-03 to
  `>=0.1.7-rc.2 <0.3.0-0`» (действующий range-claim, противоречивший манифестам). Новый комментарий:
  admission 0.2.2 читает top-level `engines.dsh` первым (иначе peers, `includePrerelease`), диапазон
  принадлежит `scripts/dsh-target.mjs` (`SUPPORTED_RANGE`) и проверяется `tests/dsh-target.test.mjs`;
  редакция 2026-10-03 — historical, заменена D-02 кампании 29. Обоснование `autoInstallPeers: false`
  сохранено (фактическое поведение не менялось).
- **`.work/plan-v0.3/README.md`, строка D04:** переписана с literal-range на «поддерживаемый диапазон из
  `scripts/dsh-target.mjs` (кампания 29: `^0.2.2-rc.5`), решение D-02 2026-11-19»; обновлена семантика
  admission (engines.dsh первым, nested игнорируется).
- Grep-граница (активные поверхности): `>=0.1.7-rc.2 <0.3.0-0` отсутствует в `README.md`,
  `pnpm-workspace.yaml`, манифестах controller/web, новом delta-доке; в `.work/plan-v0.3/README.md` —
  единственное вхождение на датированной строке 2026-10-03, теперь **явно помеченной исторической** (final-greps2).
  Остальные вхождения — в датированных записях, которые append-only и не переписываются: `adr/ADR-032`,
  `00-RECON`, `01-MASTER-PLAN` (датированный §1.4 2026-10-03), `02-PLATFORM-DELTA-0.2.0-rc.2`, плановые
  документы 20–28, `evidence/**`. Это осознанная граница (D-10: историю не переписывать); аннотирование
  master-plan/00-RECON — кандидат P-33, вне моего write scope.

## 5. Plan 29 — additive-пометки (разрешено Lead, `team-message-57b2447f`)

К плану 29 **дописаны только суффиксы** `_(историческое состояние на 2026-11-19; неактуально после
P-02/P-03 — актуальная цель в 02-PLATFORM-DELTA-0.2.2-rc.5.md)_` на 7 строках датированной факт-базы;
исходный текст не удалялся и не переформулировался:

| Строка (до/после — та же) | Что на строке | Действие |
|---|---|---|
| 3 | Goal: «MyWork … целит устаревший DSH 0.2.1-rc.5…» | + маркер |
| 5 | Spec: теги … `b830ec950` … | + маркер |
| 17 | Резюме: «Текущая цель MyWork `0.2.1-rc.5` на 0.2.2 не деградирует, а исчезает» | + маркер |
| 40 | §2.1: installed controller `engines.dsh`/peer ровно `0.2.1-rc.5` | + маркер |
| 42 | §2.1: исходники MyWork `engines.dsh`/peer ровно `0.2.1-rc.5` | + маркер |
| 43 | §2.1: staging checkout `…@ b830ec950` | + маркер |
| 291 | P-10: refused-контроли перечисляют `0.2.1-rc.5` | + маркер |

- В конец плана добавлен раздел **`## 13. Ревизии (append-only)`** с записью **R29-REV-1** (дата, причина,
  исходные номера строк, «факты не изменены»).
- Факты: строк было 420 → стало **424** (+4: пустая строка + заголовок §13 + пустая + bullet); маркеров ровно
  **7**, все на исходных номерах строк (сдвигов строк нет, вставок до них нет). Plan 29 — untracked на базе
  (`?? …29-…md`), поэтому `git diff` по нему пуст; additive-доказательство: неизменность исходных
  old_string'ов (правки — только append), неизменные номера строк, +4 строки §13, SHA-проверенный restore
  мутации (см. §6).
- Других правок плана 29 — ноль.

## 6. Команды, exit codes, мутации (полные логи — [p05-p07-docs.log](p05-p07-docs.log))

| # | Команда | Exit | Наблюдение |
|---|---|---|---|
| 1 | `node --test tests/plan-citations-gate.test.mjs` (RED, до имплементации) | **1** | 11 tests, 3 pass / **8 fail** |
| 2 | то же (GREEN, после имплементации) | **0** | 11/11 pass |
| 3 | `node scripts/check-plan-citations.mjs` (реальный корпус, до пометок плана 29) | **1** | **8 findings, 0 control failures**: 1 — перенос маркера в моём delta-доке (починено), 7 — активный план 29; positive controls сработали |
| 4 | `node scripts/check-plan-citations.mjs` (после пометок) | **0** | `scope=full … target=repository`, **PASS** |
| 5 | `node scripts/check-plan-citations.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` | **0** | `version=0.2.2-rc.5 commit=9c2670d3b target=checkout`, **PASS**; 0 control failures |
| 6 | **Мутация A:** убрать `9c2670d3` из delta-дока → гейт | **1** | `control: the delta document does not name the current commit 9c2670d3b`; restore из бэкапа → **exit 0**, SHA256 delta-дока до/после совпал (`65F88976…`) |
| 7 | **Мутация B:** снять один добавленный маркер с plan 29:40 → гейт | **1** | `retired-version-unmarked: 29-…md:40 …` → `FAIL (1 findings, 0 control failures)`; restore → **exit 0**, SHA256 плана до/после совпал (`A9033C69…`) |
| 8 | Финальный `node --test` 8 файлов: dsh-target, plan-citations, dsh-target-version, peer-gate, ui-package, publish-manifest, pack-idempotent, runner-canon | **0** | **35 tests: 35 pass / 0 fail / 0 skipped** |
| 9 | `git diff --check` | **0** | whitespace-ошибок нет |
| 10 | Greps (см. §3/§4) | — | `единственная целевая` — 0; old range на активных поверхностях — только датированная аннотированная строка plan-map |

## 7. Границы и что НЕ сделано

- Не трогал: `ci.yml` (P-04 — уже переключён его владельцем на `@deepseek-ai/dsh@0.2.2-rc.5`), root
  `package.json` (P-03), `scripts/verify-*.mjs` (P-03), `tests/dsh-gates-wiring.test.mjs` (P-03),
  `scripts/pack.mjs` (P-18), `tests/plan-citations-gate.test.mjs` — мой.
- Коммитов/`push` не делал; чужой профиль/checkout только читал. К checkout P-09 обращался read-only
  (`package.json` + `git rev-parse HEAD`), его состояние не менял.
- Полный `pnpm run check` не запускал — это P-15 (тяжёлый workspace-wide гейт); проверен focused-набор (35/35) + citation-гейт в обоих режимах.
- `git grep '0.2.1-rc.5'` по историческим записям остаётся (append-only): это ожидаемо, см. §4.
- В рабочем дереве присутствуют чужие изменения параллельных writer'ов (P-02/P-03/P-04/P-12) — не мои.

## 8. Не проверено / открытые риски

- Полная матрица `verify-dsh-compatibility` на checkout — P-10 (runtime-checkout), не P-05.
- ADR-032/00-RECON/01-MASTER-PLAN/`02-PLATFORM-DELTA-0.2.0-rc.2`/20–28 по-прежнему содержат строки старого
  диапазона как датированные записи — возможный кандидат P-33 (аннотирование), но не rewrite истории.
- `pnpm-workspace.yaml` проверен только тестами/гейтом и чтением; `pnpm install` не перезапускался (комментарии
  не влияют на поведение; lock от меня не менялся).
- Гейт `--dsh-checkout` прогнан на checkout, который готовит P-09; если runtime-checkout ещё меняет дерево,
  повторный прогон после его завершения — часть P-15/P-34.

## 9. V-M0 corrections (append-only)

- **MINOR §3.3 (коррекция grep-claim, исходное утверждение §3/§10 не удаляется).** Утверждение «`git grep 'единственная целевая'` → пусто (весь репозиторий)» было верно только на момент среза: campaign-файлы тогда были untracked, а `git grep` видит лишь tracked. На HEAD `de568f21a3b767348c398ea9b5d22e20ea2fce25` (после M0-коммитов) repo-wide grep находит: `29-…-ALIGNMENT.md:281` (текст требования P-06 в кавычках), `tests/dsh-target.test.mjs:81` (негативная assert-строка README) и evidence-файлы. Фактический критерий M0 — **README-специфичный**: `git grep -n 'единственная целевая' -- README.md` → **exit 1 (пусто)**, `node --test tests/dsh-target.test.mjs` → **exit 0** (4/4 pass, README-assert зелёный). Проверка выполнена 2026-11-19 в задаче task-24 (V-M0 delta).
