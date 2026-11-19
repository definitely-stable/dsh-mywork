# Sub-06 — инвентаризация пинов и version-claims платформы/тулчейна

- **HEAD**: `e990018da232e1dd7f543604a527638e8a52fc64` (ветка рабочая, дерево грязное только в `??` untracked).
- **Дата**: 2026-11-19. **Срез**: `packages/`, `scripts/`, `tests/`, `.github/`, `README.md`, root `package.json`, `pnpm-workspace.yaml`, `tsconfig*.json`, `docs/`. Исключено: `node_modules/`, `lib/`, `.work/`, `.tmp/`, `.git/` (`.work/` упоминается только как внешняя зависимость гейта).
- **Поисковые шаблоны** (`git grep -n -I`, hidden-каталоги — только через явный путь/`git grep`, т.к. `rg` по умолчанию их пропускает): `0.2.1-rc.5`, `0.2.2-`, `0.2.0-rc.2`, `b830ec950`, `639ed015`, `0.1.7-rc.2`, `c7c4c725`, `includePrerelease`, `engines`, `peerDependencies`, `@deepseek-ai/dsh`, `node-version`, `22.19.0`, `24.22.1`, `dsh --version`, `npm install -g @deepseek-ai/dsh`, `DSH_CHECKOUT`, `DSH_HOME`, `--dsh-checkout`, `02-PLATFORM-DELTA`, `verify-dsh`, `@deepseek-ai/cordis`, `packageManager`.
- **Найдено**: 24 сайта, кодирующих DSH-таргет, в 12 файлах (+1 внешний артефакт `.work/plan-v0.3/02-PLATFORM-DELTA-0.2.1-rc.5.md`); 12 сайтов смежного тулчейна (Node/pnpm/cordis/TS). `639ed015` и `DSH_CHECKOUT` — **0 совпадений**; `DSH_HOME` встречается ~60 раз, но как runtime-путь, версии не кодирует.

**Легенда уровней**: `[C]` контракт/манифест (код), `[G]` gate/CI, `[R]` ожидание теста/скрипта, `[P]` doc-claim, `[H]` историческое (не трогать).

## 1. Инвентарь: DSH-таргет

| # | pin/claim | file:line | current value | role | что требует 0.2.2-rc.5 | кто поймает stale | риск если пропустить |
|---|---|---|---|---|---|---|---|
| 1 | `engines.dsh` controller `[C]` | `packages/controller/package.json:30` | `0.2.1-rc.5` (exact) | compat gate (Host читает exact как `=`) | заменить на `0.2.2-rc.5` | `tests/dsh-target-version.test.mjs:8`, `tests/peer-gate.test.mjs:74` (exact-string, gate L) | hard-fail gate L; при «согласованном» отставании — **silent pass** |
| 2 | peer `@deepseek-ai/dsh` controller `[C]` | `packages/controller/package.json:34` | `0.2.1-rc.5` | единственный канал, который реально читает `evaluatePluginCompatibility` | `0.2.2-rc.5` | `dsh-target-version:9`, `peer-gate:75` | hard-fail; иначе Host откажет в mount (gate P) |
| 3 | peer `@deepseek-ai/dsh` web `[C]` | `packages/web/package.json:39` | `0.2.1-rc.5` | то же для web-бандла | `0.2.2-rc.5` | `dsh-target-version:9`, `peer-gate:75` | hard-fail |
| 4 | `engines.dsh` web `[C]` | `packages/web/package.json:44` | `0.2.1-rc.5` | compat gate | `0.2.2-rc.5` | `dsh-target-version:8`, `peer-gate:74`, `tests/ui-package.test.mjs:160` | hard-fail (три независимых assert) |
| 5 | CLI-пин CI `[G]` | `.github/workflows/ci.yml:203` | `npm install -g @deepseek-ai/dsh@0.2.1-rc.5` | gate P: единственная реальная проверка «бандл монтируется на этой платформе» | `@0.2.2-rc.5` | **никто статусно**; только gate P в рантайме (нужна сеть+CLI) | при отставании обоих (манифесты+CI) — **green CI на устаревшем таргете**; при рассинхроне — hard-fail gate P |
| 6 | комментарий «Keep it aligned with engines.dsh» `[G]` | `.github/workflows/ci.yml:201` | текст обещания | декларация инварианта без исполнителя | сослаться на единый источник, а не на «оба бандла» | нет | обещание живёт отдельно от проверки |
| 7 | doc-claim о таргете `[P]` | `README.md:423` | «DSH `0.2.1-rc.5` — единственная целевая версия…» | единственная публичная формулировка таргета | переписать на `0.2.2-rc.5`, **сохранив** клаузу про исторический `0.2.0-rc.2` | нет точного assert; `check-plan-citations` слеп к `0.2.1-rc.5` | **silent drift**: README обещает снятый таргет |
| 8 | assert версии `[R]` | `tests/dsh-target-version.test.mjs:8` | `'0.2.1-rc.5'` | exact-string, самоописание бандлов | `'0.2.2-rc.5'` | сам тест (gate L) | hard-fail; но литерал в тесте — не внешний якорь |
| 9 | assert peer `[R]` | `tests/dsh-target-version.test.mjs:9` | `'0.2.1-rc.5'` | exact-string | `'0.2.2-rc.5'` | сам тест | hard-fail |
| 10 | `manifest.dsh.engines === undefined` `[R]` | `tests/dsh-target-version.test.mjs:10` | «nested игнорируется Host» | запрет вложенного поля | без изменений | сам тест | нет |
| 11 | exact-string engines `[R]` | `tests/peer-gate.test.mjs:74` | `'0.2.1-rc.5'` | exact-string по всем `packages/*`, кроме controller/web — «must be undefined» | `'0.2.2-rc.5'` | сам тест | hard-fail |
| 12 | exact-string engines (web) `[R]` | `tests/ui-package.test.mjs:160` | `'0.2.1-rc.5'` | D04-контракт публикуемого пакета | `'0.2.2-rc.5'` | сам тест | hard-fail |
| 13 | commit пина `[R]` | `scripts/verify-dsh-build.mjs:13` | `b830ec950faba0a46dda564be3e2d854afed94f1` | exact git-SHA preflight | `9c2670d3…` (полный SHA 0.2.2-rc.5) | только сам скрипт — **оркестратором не вызывается** | **silent**: устаревший preflight никто не запускает |
| 14 | version пина `[R]` | `scripts/verify-dsh-build.mjs:15` | `'0.2.1-rc.5'` | exact-string по `package.json` чекаута | `'0.2.2-rc.5'` | сам скрипт (orphan) | **silent** |
| 15 | PASS-строка `[R]` | `scripts/verify-dsh-build.mjs:28` | `PASS (0.2.1-rc.5, …)` | косметика/лог | обновить текст | нет | вводит в заблуждение в логах |
| 16 | commit пина `[R]` | `scripts/verify-dsh-compatibility.mjs:12-13` | `b830ec950…` | exact git-SHA | `9c2670d3…` | сам скрипт (orphan) | **silent** |
| 17 | список вердиктов `[R]` | `scripts/verify-dsh-compatibility.mjs:17` | `['0.2.0-rc.2','0.2.1-rc.4','0.2.1-rc.5','0.2.1','0.2.2-alpha.2','0.3.0']` | положительный+отрицательные контроли | добавить `0.2.2-rc.5` как **admitted**, `0.2.1-rc.5` перевести в **refused** | сам скрипт (orphan) | **silent**; при запуске — hard-fail на строке 19 |
| 18 | предикат admitted `[R]` | `scripts/verify-dsh-compatibility.mjs:19` | `version === '0.2.1-rc.5'` | exact-string «ровно одна версия принята» | `version === '0.2.2-rc.5'` | сам скрипт | hard-fail при запуске |
| 19 | форма refusal `[R]` | `scripts/verify-dsh-compatibility.mjs:20` | `{ 'engines.dsh': '0.2.1-rc.5' }` | deepEqual по requirements | `'0.2.2-rc.5'` | сам скрипт | hard-fail при запуске |
| 20 | `CURRENT_COMMIT` `[G]` | `scripts/check-plan-citations.mjs:62` | `'b830ec950'` (короткий) | позитивный контроль дельты | `'9c2670d3'` | сам гейт (при `--dsh-checkout` берётся из чекаута, **в CI — нет**) | **self-referential silent pass** (см. §3) |
| 21 | `CURRENT_VERSION_FALLBACK` `[G]` | `scripts/check-plan-citations.mjs:65` | `'0.2.1-rc.5'` | fallback версии, когда чекаут не передан | `'0.2.2-rc.5'` | сам гейт | **self-referential**: CI сверяет доку с собственной константой |
| 22 | имя delta-документа `[G]` | `scripts/check-plan-citations.mjs:368` | `02-PLATFORM-DELTA-0.2.1-rc.5.md` | позитивный контроль «документ существует» | новый `02-PLATFORM-DELTA-0.2.2-rc.5.md` (+ переименование/архив старого) | сам гейт | hard-fail gate L (control failure), но с невнятным сообщением |
| 23 | имя delta в сообщении `[G]` | `scripts/check-plan-citations.mjs:370` | тот же литерал | текст control-ошибки | синхронно с :368 | — | расхождение текста и факта |
| 24 | патч имени в фикстуре `[R]` | `tests/plan-citations-gate.test.mjs:69` | `.replace(/2-PLATFORM-DELTA-0\.2\.1-rc\.5\.md/g, …)` | фикстура переписывает имя | обновить regex вместе с :368 | сам тест | при рассинхроне `.replace()` **молча no-op** → падает «full scope» тест (hard-fail, причина неверная) |
| 25 | стейл-claim о диапазоне `[P]` | `pnpm-workspace.yaml:4-17` | «The declared range was revised on 2026-10-03 to `>=0.1.7-rc.2 <0.3.0-0`» | объяснение решения; **противоречит манифестам** (там exact) | переписать: exact `0.2.2-rc.5`, история 0.1.7→0.2.0 остаётся | нет (комментарий YAML) | вводит в заблуждение при retarget: соблазн вернуть range «как задокументировано» |

## 2. Смежный тулчейн (не DSH-таргет, но версии-пины)

| pin | file:line | value | role | требуется при retarget | enforcement | риск |
|---|---|---|---|---|---|---|
| `engines.node` (root) `[C]` | `package.json:10` | `^24.22.1` | engine floor | без изменений (если 0.2.2 не поднимет floor — проверить отдельно) | `tests/peer-gate.test.mjs:48` | — |
| `engines.node` (bundles) `[C]` | `packages/controller/package.json:29`, `packages/web/package.json:43` | `^24.22.1` | engine floor | без изменений | `peer-gate:48` | — |
| `PINNED_NODE` `[G]` | `scripts/check-runtime.mjs:26` | `'24.22.1'` | единственный источник Node-пина (импортируется тестом) | без изменений | `peer-gate:5,11`, `check-runtime` в gate L | — |
| CI node-version `[G]` | `.github/workflows/ci.yml:47,132,193` | `'24.22.1'` | production jobs | без изменений | `peer-gate:52-62` (exact, по всем job'ам) | — |
| CI negative node `[G]` | `.github/workflows/ci.yml:94,100` | `'22.19.0'` | negative job `node22-refusal` | без изменений | `peer-gate:61` (`deepEqual(['22.19.0'])`) | — |
| README Node-claim `[P]` | `README.md:421` | `Node.js 24.22.1` / `^24.22.1` | doc-claim | без изменений | `peer-gate:66-67` (точный substring) | — |
| pnpm `[C]` | `package.json:8` + `README.md:422` | `pnpm@12.4.2` | packageManager | без изменений | нет прямого assert (README/манифест не сверяются) | **silent** расхождение |
| cordis peer `[C]` | `packages/controller/package.json:33` | `^4.0.2` | platform-adjacent peer | проверить, какой cordis несёт 0.2.2-rc.5 | нет сверки с чекаутом | **silent**: range примет чужой cordis |
| cordis dev `[C]` | `package.json:25`, `packages/controller/package.json:37` | `4.0.5` (в lock единственная) | против этого билдится бандл | возможно поднять | нет assert «cordis == cordis в DSH-чекауте» | **silent** API-drift |
| `@types/node` `[R]` | `package.json:26` | `^22.20.0` | типы Node | рассмотреть `^24.x` (сейчас типы Node 22 при рантайме 24) | нет | **silent**: typecheck не видит Node-24 API |
| TypeScript/tsdown `[R]` | `package.json:27-28` | `~6.0.3`, `0.22.2` | build toolchain | без изменений | lockfile | — |
| Delta-документ `[P]` | `.work/plan-v0.3/02-PLATFORM-DELTA-0.2.1-rc.5.md` (вне среза) | имя + контент | позитивный контроль гейта | новый документ под 0.2.2 | `check-plan-citations:368` | hard-fail gate L |

## 3. Качество гейтов: где зубов нет

- **Точные строки vs semver**: все значения — exact-string (`engines.dsh`, peer, CI `@version`). Диапазонов в манифестах **нет**; `includePrerelease` фигурирует только в комментариях (`pnpm-workspace.yaml:7`, `check-plan-citations.mjs:16`) — код его не задаёт. Следствие: любая смена таргета = правка литералов в 12 файлах, semver-совместимость не «прощает» ничего.
- **Осиротевшие гейты**: `scripts/verify-dsh-build.mjs` и `scripts/verify-dsh-compatibility.mjs` не имеют npm-скрипта, шага в CI, упоминания в README и ни одного теста, который их вызывает (`git grep verify-dsh` → только usage-строки внутри них). Оба содержат самые сильные проверки (exact SHA + exact version + 12 вердиктов) и **никогда не запускаются автоматически** → их устаревание — silent.
- **`check-plan-citations` в CI сверяет доку с собственной константой**: без `--dsh-checkout` `currentVersion()`/`currentCommit()` возвращают `CURRENT_VERSION_FALLBACK`/`CURRENT_COMMIT` (`check-plan-citations.mjs:194-212`). CI (`.github/workflows/ci.yml:67`) запускает гейт **без** `--dsh-checkout` → позитивный контроль проверяет «документ называет ту версию, что записана в гейте», а не «ту, что в чекауте». Согласованная правка константы и документа проходит при любом реальном таргете. Это главная беззубость в моём срезе.
- **`check-plan-citations` не знает про `0.2.1-rc.5`**: правила — только `SUPERSEDED_RANGE = '>=0.1.7-rc.2 <0.2.0'` (:59) и паттерны `0.1.7-rc.2`/`c7c4c725` (:128,:131). README:423 и манифесты со «старым» `0.2.1-rc.5` гейт **не пометит** — он защищает предыдущую миграцию, не текущую.
- **CI-пин CLI не проверяется ни одним тестом**: `peer-gate.test.mjs` парсит `ci.yml` только на `node-version:` (:39-44). `runner-canon.test.mjs:30` фиксирует список root-скриптов без `verify:dsh`. Строка `.github/workflows/ci.yml:203` живёт на честном слове комментария :201.
- **Что действительно с зубами**: `tests/dsh-target-version.test.mjs`, `tests/peer-gate.test.mjs:74`, `tests/ui-package.test.mjs:160` — exact-string, падают при любой рассинхронизации манифестов и литералов тестов. Но внешнего якоря (реальный 0.2.2-rc.5) у них нет: правка «манифест+тест» одновременно всегда зелёная.
- **Node-часть — эталон качества**: один источник (`PINNED_NODE`), трёхсторонняя сверка (манифесты ↔ README ↔ все `node-version` в CI) + negative-джоб. DSH-пин такой схемы не имеет.
- **Скрытые каталоги**: `.github/` не виден `rg` по умолчанию — при повторной инвентаризации это источник ложно-отрицательных результатов (мои первые прогоны его не видели; найден только явным путём).

## 4. Опции (без выбора)

| | A. Exact pin per release | B. Bounded range |
|---|---|---|
| Значение | `engines.dsh`/peer = `0.2.2-rc.5` | напр. `>=0.2.1-rc.5 <0.3.0-0` (или `~0.2.2-rc.5`) |
| Код | правка 4 полей в 2 манифестах | то же, но значение-диапазон; `engines.dsh` и peer обязаны совпадать (`peer-gate:75`) |
| CI | `ci.yml:203` → `@0.2.2-rc.5`; **плюс** новый тест-сверка `ci.yml` ↔ манифесты (иначе дыра остаётся при любой опции) | то же; в CI всё равно нужен exact CLI-пин — range в gate P нерепродуцируем |
| Тесты | 4 exact-string литерала (`dsh-target-version:8,9`, `peer-gate:74`, `ui-package:160`) + `verify-dsh-compatibility:17,19,20` | те же литералы становятся диапазоном → assert'ы надо переписать на semver-проверку (`satisfies`), иначе они закрепят строку; `verify-dsh-compatibility` требует списка admitted-версий |
| Скрипты | `verify-dsh-build:13,15`, `verify-dsh-compatibility:12-13`, `check-plan-citations:62,65` — только version/SHA | те же + объяснить в `check-plan-citations`, почему `0.2.1-rc.5` теперь refused-контроль |
| Docs | `README.md:423` (одна строка), `pnpm-workspace.yaml:9` (убрать стейл-claim) | то же + зафиксировать политику «что считается проверенным» (сейчас README:421 формулирует её только для Node) |
| Риск | hard-fail при любом движении платформы (шумно, зато явно); нужен релиз-такт на каждый rc | **тихий проход** на непроверенной промежуточной версии: `includePrerelease`-поведение Host не наше, а тесты перестают различать «та версия» и «любая из диапазона»; gate P проверит одну точку |

## 5. Must-touch checklist (12 файлов + 1 внешний)

- [ ] `packages/controller/package.json:30` — `engines.dsh`
- [ ] `packages/controller/package.json:34` — peer `@deepseek-ai/dsh`
- [ ] `packages/web/package.json:39` — peer
- [ ] `packages/web/package.json:44` — `engines.dsh`
- [ ] `.github/workflows/ci.yml:203` — CLI-пин (+ :201 комментарий)
- [ ] `README.md:423` — claim (историческую клаузу сохранить)
- [ ] `tests/dsh-target-version.test.mjs:8,9`
- [ ] `tests/peer-gate.test.mjs:74`
- [ ] `tests/ui-package.test.mjs:160`
- [ ] `scripts/verify-dsh-build.mjs:13,15,28`
- [ ] `scripts/verify-dsh-compatibility.mjs:12-13,17,19,20`
- [ ] `scripts/check-plan-citations.mjs:62,65,368,370`
- [ ] `tests/plan-citations-gate.test.mjs:69` (regex имени delta)
- [ ] `pnpm-workspace.yaml:9` — стейл-claim о `>=0.1.7-rc.2 <0.3.0-0`
- [ ] внешний `.work/plan-v0.3/02-PLATFORM-DELTA-0.2.1-rc.5.md` → новый документ (вне моего среза)

## 6. Do-not-touch (историческое — значение обязано остаться)

- [H] `docs/ops/profile-restore.md:8` — `dsh-v0.2.0-rc.2` (запись drill'а F-03 от 2026-10-03).
- [H] `README.md:423` — клауза «Исторический рабочий launcher на `0.2.0-rc.2`…»: меняется только целевая половина строки.
- [H] `pnpm-workspace.yaml:9-10` — история «`<0.2.0` admitted 0.2.0-rc.2 only through `includePrerelease`»; убрать надо только утверждение о действующем диапазоне.
- [H] `scripts/check-plan-citations.mjs:6-21,59,69,84-131` — наследие `0.1.7-rc.2`/`c7c4c725`: `SUPERSEDED_RANGE`, `STALE_VERSION_PATTERN`, `STALE_COMMIT_PATTERN`, `HISTORICAL_MARKERS`, `HISTORICAL_ARTIFACTS`.
- [H] `tests/plan-citations-gate.test.mjs:41,67-68` — фикстурные константы (`aaaaaaaab`, `0.0.0-test`) и механизм подмены: они специально не следуют за пином.
- [H] `scripts/verify-dsh-compatibility.mjs:17` — элементы `0.2.0-rc.2`, `0.2.1-rc.4` остаются **negative controls**; `0.2.1-rc.5` переезжает из admitted в refused, но не удаляется.
- [H] `.github/workflows/ci.yml:94,100` + `tests/peer-gate.test.mjs:13` + `tests/storage/sqlite-runtime.test.mjs:26,73` — Node 22.19.0 как исторический/negative runtime.
- [H] `.work/plan-v0.3/02-PLATFORM-DELTA-0.2.0-rc.2.md`, `90..93-*`, `evidence/**` — append-only (вне среза, но гейт на них опирается).
- [H] `.work/reports/dsh-migration-2026-10-31.md` — на него ссылается README:423.

## 7. Дублированные источники истины (кандидаты на централизацию)

1. Версия таргета — **6 независимых литералов** в 5 «исполнителях»: 2 манифеста (×2 поля), `ci.yml:203`, `README:423`, `check-plan-citations:65`, `verify-dsh-build:15`, `verify-dsh-compatibility:19-20` + 4 литерала в тестах. Предложение: `scripts/lib/dsh-target.mjs` (или `dsh-target.json`) c `{version, commit}`, импортируемый всеми скриптами; тесты сверяют манифесты с ним, а не с собственным литералом; манифесты редактируются вручную, но проверяются одним assert'ом. Ограничение: `package.json` не может импортировать JS — нужен генератор или тест-компаратор.
2. Коммит — `b830ec950` живёт в 3 местах: `verify-dsh-build:13` (полный), `verify-dsh-compatibility:12` (полный), `check-plan-citations:62` (короткий). Разная длина = разный формат сравнения.
3. Имя delta-документа — `check-plan-citations:368,370` + regex в `tests/plan-citations-gate.test.mjs:69`: три копии одного имени.
4. Node-пин — **образцово** централизован (`check-runtime.mjs:26` → импорт в тест), это модель для DSH-версии.
5. `pnpm-workspace.yaml:4-17` — единственное место, где заявлен диапазон, и он уже не соответствует манифестам: комментарий-как-источник-истины без проверки.
