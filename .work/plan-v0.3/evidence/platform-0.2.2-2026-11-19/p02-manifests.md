# P-02 — манифесты, версии и ripple тестов (кампания 29, срез E0/M0)

- **Срез:** P-02 плана [29-PLATFORM-0.2.2-ALIGNMENT](../../29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md) (M0), board `task-3`.
- **Исполнитель:** m0-target (один writer на свои файлы, L-05).
- **База:** repo `H:\Repo\DSH-MyWork`, ветка `stage5/board-surface`, HEAD `e990018da232e1dd7f543604a527638e8a52fc64` (не двигался).
- **Node:** pinned `C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe` v24.22.1 (L-03); `$env:npm_execpath` = штатный `pnpm.mjs` 12.4.2; `$env:TEMP=$env:TMP=C:\Users\Dmitry\AppData\Local\Temp`.
- **Статус:** `READY_FOR_REVIEW` (не PASS; приёмка — Lead/owner).
- **Логи (полные):** [p02-manifests.log](p02-manifests.log) — конкатенация всех прогонов ниже с маркерами секций.

## 1. Dependency gate

| Проверка | Команда/факт | Результат |
|---|---|---|
| task-1 (P-01) завершён на board | `team_task_get task-1` → `completed` rev3; board снял block с task-3 | подтверждено |
| `scripts/dsh-target.mjs` существует и содержит контракт | `Test-Path scripts/dsh-target.mjs` → True; прочитан: `TARGET_VERSION='0.2.2-rc.5'`, `TARGET_COMMIT='9c2670d3bce5275e0d1610272958121af87787bb'`, `SUPPORTED_RANGE='^0.2.2-rc.5'`, `TESTED_VERSIONS=['0.2.2-rc.5']` | подтверждено |
| `tests/dsh-target.test.mjs` — enforcement-тест P-01 | существует; 4 теста (constants/manifests/CI/README) | используется как внешний якорь, **не правился** |
| RED-first база до правок | см. §3 RED-BASELINE | 20 tests: 17 pass / 3 fail (все 3 — surfaces P-02/P-04/P-06) |

## 2. Решения и границы

- **D-02=A:** манифесты объявляют **диапазон** `SUPPORTED_RANGE = ^0.2.2-rc.5` в `engines.dsh` (top-level) и в peer `@deepseek-ai/dsh`; nested `dsh.engines` отсутствует. Exact-пин `0.2.2-rc.5` — только CLI-пин CI/staging (P-04).
- **D-08=A:** версии обоих поставляемых пакетов `0.1.0 → 0.2.0`. Корневой `package.json` (private workspace) — не мой scope (P-03), не трогался.
- **E-01:** ripple-тесты больше не держат литералы таргета — импортируют `SUPPORTED_RANGE` из `scripts/dsh-target.mjs` (та же модель, что Node-пин через `check-runtime.mjs`).
- **Cordis-поля не трогались** (P-12): controller devDep `@deepseek-ai/cordis: 4.0.5`, peer `^4.0.2` — до/после сверены.
- **CHANGELOG — N/A:** в root/`packages/` нет ни одного `CHANGELOG.md`, `git grep` по репо пуст ⇒ repo-конвенции нет; файлов не выдумывал (согласовано с Lead).
- **Scope extension (одобрен Lead):** `packages/controller/src/index.ts:1032` `CONTROLLER_VERSION = '0.1.0' → '0.2.0'`. Причина: `scripts/smoke.mjs:109` сверяет константу с версией манифеста, а `smoke.mjs` — шаг `pnpm run check` (`scripts/workspace.mjs:19`); без ripple бамп версии сделал бы полный гейт P-15 красным. Правка — ровно одна строка константы.

## 3. RED-first (до/после правок)

| # | Когда | Команда (pinned node) | Exit | Наблюдение |
|---|---|---|---|---|
| R1 | до любых правок P-02 | `node --test tests/dsh-target.test.mjs tests/dsh-target-version.test.mjs tests/peer-gate.test.mjs tests/ui-package.test.mjs tests/publish-manifest.test.mjs tests/scripts-pack-idempotent.test.mjs` | **1** | 20 tests, **17 pass / 3 fail**: `P-01 both delivered bundles declare the supported range` (controller `0.2.1-rc.5` ≠ `^0.2.2-rc.5`), `P-01 CI installs the exact target CLI…` (P-04), `P-01 README names the target…` (P-06). Пять ripple-файлов зелены — они ещё кодировали старое состояние. |
| R2 | ripple-тесты уже импортируют `SUPPORTED_RANGE`/`0.2.0`, манифесты ещё старые | `node --test tests/dsh-target-version.test.mjs tests/peer-gate.test.mjs tests/ui-package.test.mjs tests/publish-manifest.test.mjs tests/scripts-pack-idempotent.test.mjs` | **1** | 16 tests, **12 pass / 4 fail**: `dsh-target-version`, `peer-gate`, `ui-package` (range `^0.2.2-rc.5` vs `0.2.1-rc.5`), `publish-manifest` (`0.2.0` vs `0.1.0`). `scripts-pack-idempotent` — 2 pass **by design**: он теперь выводит имя tarball'а из манифеста, поэтому не может «покраснеть от версии», его чувствительность доказывается мутацией M2b. |

## 4. Что изменено

| Файл | Изменение |
|---|---|
| `packages/controller/package.json` | `version 0.1.0→0.2.0`; `engines.dsh 0.2.1-rc.5→^0.2.2-rc.5`; peer `@deepseek-ai/dsh 0.2.1-rc.5→^0.2.2-rc.5` |
| `packages/web/package.json` | то же (version, engines.dsh, peer) |
| `packages/controller/src/index.ts:1032` | `CONTROLLER_VERSION = '0.1.0' → '0.2.0'` (единственная строка; ripple `smoke.mjs:109`) |
| `tests/dsh-target-version.test.mjs` | импорт `SUPPORTED_RANGE` вместо литералов; тест переименован в «supported DSH range (D-02)»; nested `dsh.engines` assert сохранён |
| `tests/peer-gate.test.mjs` | импорт `SUPPORTED_RANGE`; `engines.dsh === SUPPORTED_RANGE` (peer-equality assert :75 сохранён); имя теста обновлено |
| `tests/ui-package.test.mjs` | импорт `SUPPORTED_RANGE`; `engines.dsh === SUPPORTED_RANGE` (D04-контракт сохранён) |
| `tests/publish-manifest.test.mjs:98` | ожидаемая версия tarball-контракта `0.1.0 → 0.2.0` |
| `tests/scripts-pack-idempotent.test.mjs` | leftover-имя tarball'а теперь **выводится из манифеста** controller (`tarballName(controllerManifest)`), вместо литерала `0.1.0`; добавлены два assert'а, из-за которых stale-литерал не может пройти незамеченным: basename(produced) === basename(leftover) и leftover удалён до пака |

Diff: 8 файлов, `33 insertions(+), 18 deletions(-)`. `git diff --check` → exit 0 (только безобидные CRLF-warnings от git при autocrlf).

## 5. Команды, exit codes, наблюдения (после правок)

| Команда | Exit | Наблюдение |
|---|---|---|
| controller build: `node scripts/with-build-lock.mjs controller <pinned node> node_modules/tsdown/dist/run.mjs` (cwd `packages/controller`) | **0** | `lib/index.js 2.24 MB`, `Build complete in 828ms` (нужен, чтобы `smoke.mjs` увидел новый `CONTROLLER_VERSION` в собранном `lib/`) |
| `node ../../node_modules/typescript/bin/tsc --noEmit -p tsconfig.json` (controller) | **0** | пустой вывод |
| то же (web) | **0** | пустой вывод |
| `node --test tests/dsh-target.test.mjs tests/dsh-target-version.test.mjs tests/peer-gate.test.mjs tests/ui-package.test.mjs tests/publish-manifest.test.mjs tests/scripts-pack-idempotent.test.mjs` | **1** | 20 tests, **18 pass / 2 fail**: остались ровно `P-01 CI installs the exact target CLI…` (P-04, m0-gates) и `P-01 README names the target…` (P-06, мой task-5). Манифест-assert P-01 зелёный. `skipped 0`. |
| `node scripts/smoke.mjs` | **0** | `controller mounted … version=0.2.0`, `stopped … version=0.2.0`, `smoke: all steps passed` |
| `git diff --check` | **0** | whitespace-ошибок нет |

## 6. Мутационный контроль (все мутации откачены; финальный прогон — доказательство отката)

| ID | Мутация | Тест(ы) | Exit / наблюдение | Откат |
|---|---|---|---|---|
| M1 | `packages/controller/package.json` `engines.dsh` вернуть в exact `0.2.1-rc.5` | `dsh-target-version` + `peer-gate` + `dsh-target` | **1**; 9 tests, 4 pass / **5 fail**: `both delivered MyWork bundles declare the supported DSH range` (controller), `P-01 both delivered bundles declare the supported range`, `only the delivered bundles declare the supported DSH range` (+2 заранее известных P-04/P-06) | восстановлено на `^0.2.2-rc.5` |
| M2a | `packages/controller/package.json` `version` вернуть в `0.1.0` | `publish-manifest` + `pack-idempotent`; затем `smoke.mjs` | tests **1**: 6 tests, 5 pass / **1 fail** (`the tarball name is version-derived`); smoke **1**: `CONTROLLER_VERSION must match package.json` — подтверждает, что scope-extension на `src/index.ts` обязателен | версия восстановлена на `0.2.0` |
| M2b | в `scripts-pack-idempotent` подменить manifest-derived версию stale-литералом `'0.1.0'` (имитация дрейфа) | `scripts-pack-idempotent` | **1**; 2 tests, 1 pass / **1 fail**: `the packer writes the version-derived name it cleaned up` — тест действительно способен падать, не вакуумный | возвращено `tarballName(controllerManifest)` |
| R | финальный прогон после всех откатов | 6 файлов + smoke | 20 tests 18 pass / 2 fail (только P-04/P-06), smoke **0** | — |

## 7. Границы и что НЕ делалось

- Не трогал: root `package.json` (P-03), `.github/workflows/ci.yml` (P-04), `README.md` (P-06), `scripts/pack.mjs` (P-18; его JSDoc-пример `dsh-mywork-controller-0.1.0.tgz` после бампа станет стейл — записан Lead'у кандидатом P-18/P-07), Cordis devDep/peer (P-12), `scripts/verify-*.mjs` (P-03), `tests/dsh-target.test.mjs` (P-01, не ослаблялся).
- Коммитов/`push` не делал (L-02: коммиты — только по отдельному поручению Lead; в моём задании их нет).
- Полный канонический `pnpm run check` не запускал: это P-15, тяжёлый workspace-wide гейт; срез проверен focused-тестами + smoke + typecheck.
- `packages/web/lib` не пересобирал: web-тесты читают уже собранный `lib/client.js` и манифест; version-констант в web-src нет.
- В рабочем дереве присутствуют чужие `M`-файлы параллельных writer'ов (`package.json`, `scripts/verify-dsh-*.mjs`, `scripts/verify-profile.mjs`, `.work/plan-v0.3/README.md`) — не мои, не правил.
- Мутационный мусор удалён: 0-байтный `packages/controller/dsh-mywork-controller-0.1.0.tgz`; исторический `.tmp/`-каталог миграции внутри `packages/controller` не трогал.

## 8. Не проверено / открытые риски

- Admission диапазона `^0.2.2-rc.5` реальным host-кодом 0.2.2 — доказывается P-10 на checkout (P-09), не здесь.
- CI-пин и README — красные by design до P-04/P-06; их позеленение — не моя зона (P-04 — m0-gates, P-06 — task-5 этого же owner'а).
- `smoke.mjs` зелёный на **пересобранном** `lib/`; в обычном `pnpm run check` build предшествует smoke, поэтому порядок корректен, но локально это означает: после правки `src/index.ts` нужен build до smoke (что я и сделал под build-lock).
- Тарифные/tarball-имена изменились (`…-0.2.0.tgz`); обновление профиля/lock потребителя — P-17/P-18, не P-02.
> **V-M0 NIT-коррекция (append-only, 2026-11-19):** утверждение `team_task_get task-1 → completed rev3` — **single-run, log not preserved**: состояние board прочитано в момент среза и с тех пор менялось; лог не сохранялся (V-M0 §3.5).
