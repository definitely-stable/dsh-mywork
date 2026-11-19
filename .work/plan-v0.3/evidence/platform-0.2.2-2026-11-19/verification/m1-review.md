# V-M1 — независимая верификация

**Кампания:** 29 / M1 (P-09…P-16). **Репозиторий:** `H:\Repo\DSH-MyWork`, ветка `stage5/board-surface`,
**HEAD `62187cf`** (проверяемый код — `40c815e` + docs-коммит `62187cf`, который добавляет только evidence-файлы).
**Target:** `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` @ `9c2670d3bce5275e0d1610272958121af87787bb`
(локальный тег `analysis-dsh-v0.2.2-rc.5`). **Дата:** 2026-11-20, ~01:25–02:05 +05:00.
**Режим:** read-only верификатор; единственные записи — этот файл и gitignored `.tmp/m1-review/`.
**Env (проверенная форма):** pinned Node **v24.22.1** первым в `PATH`; `pnpm.cmd`-шим `.tmp/pnpm-launch` в `PATH`;
`npm_execpath` = pnpm 12.4.2 `pnpm.mjs`; `TEMP/TMP=C:\Users\Dmitry\AppData\Local\Temp`.

---

## 1. Вердикт

**PASS WITH FINDINGS.**

M1-состояние воспроизводится: полный гейт `2707/2707 pass, 0 fail/skip`, все focused-гейты зелёные, оба
пойманных P-15 дефекта реальны, а их фиксы имеют зубы (мутации (c) и (d) дают ровно заявленный RED),
D-1 подтверждён по исходникам target и закрыт типизированной пробой. **Но обязательная мутация P-16 №3
(«убрать required/self-check → красный») не краснеет:** удаление `selfCheck.start()` в web-mount и удаление
`sessionController` из `HOST_REQUIRED_SERVICES` оставляют focused-наборы зелёными (`86/86` и `24/24`).
Продуктовый код на HEAD корректен — дефект в зубах E-03/приёмки (MAJOR). До фикса M1 не принимать (P-16:
«все BLOCKER/MAJOR закрыты и delta-верифицированы; иначе M2 не начинается»).

Счёт: **0 BLOCKER, 1 MAJOR, 1 MINOR, 5 NIT.**

---

## 2. Проверенные команды

Все команды — мои собственные прогоны на дереве `62187cf`; `node` = pinned v24.22.1. `*>` — полный лог в
`.tmp/m1-review/`.

| # | Команда | Exit | Наблюдение |
|---|---|---|---|
| 1 | `node --test tests/preflight.test.mjs tests/host-contract-shape.test.mjs tests/web-locales.test.mjs tests/cordis-pins.test.mjs tests/boundaries.test.mjs tests/plan-citations-gate.test.mjs tests/dsh-target.test.mjs tests/dsh-gates-wiring.test.mjs tests/ci-pins.test.mjs` | **0** | `116 tests / 116 pass / 0 fail / 0 cancelled / 0 skipped / 0 todo` (3.6 s) |
| 2 | `node --test tests/dsh-target.test.mjs tests/dsh-target-version.test.mjs` | **0** | `5/5 pass` |
| 3 | `node --test tests/preflight.test.mjs` | **0** | `24/24 pass` |
| 4 | `node --test tests/boundaries.test.mjs tests/preflight.test.mjs` | **0** | `56/56 pass` (32 + 24) |
| 5 | `node --test tests/web-attention…web-board…web-drag-scroll…web-locales…web-motion…web-moves…web-routes…ui-attributes` | **0** | `156/156 pass / 0 skipped` — совпадает с P-14 §4 row 9 |
| 6 | `node --test tests/attention-catalog.test.mjs tests/attention-commands.test.mjs tests/attention-composed.test.mjs tests/attention-routes.test.mjs tests/board-attention-facts.test.mjs` | **0** | `84/84 pass` после удаления stale `.tmp/t08-attention-libs` |
| 7 | `node scripts/verify-dsh-build.mjs --dsh-checkout …\dsh-0.2.2-rc.5` | **0** | `DSH preflight: PASS (0.2.2-rc.5 @ 9c2670d3bc, 371 verified client artifacts)` |
| 8 | `node scripts/verify-dsh-compatibility.mjs --dsh-checkout …` | **0** | `PASS (…; 22 real admission verdicts across controller/web)`; 7 refused + 1 tested + 3 untested на каждый bundle |
| 9 | `node scripts/verify-dsh-host-contract.mjs --dsh-checkout …` | **0** | `PASS (17 canonical seams, 17 resolved, 1 changed)`; changed = `sessionController.inspect: removed-as-declared`, defect-list пуст |
| 10 | `node scripts/smoke.mjs` | **0** | `smoke: all steps passed`; `host preflight REFUSED (missing-required-service:sessionController,agents,commands,webServer,connection)` в smoke-контексте — ожидаемо |
| 11 | `node scripts/check-plan-citations.mjs` | **0** | `PASS (scope=full)`, `version=0.2.2-rc.5 commit=9c2670d3b target=repository` |
| 12 | `node scripts/check-plan-citations.mjs --dsh-checkout …` | **0** | `PASS (scope=full)`, `target=checkout` |
| 13 | **Мутация:** `# ` перед двумя `node scripts/verify-dsh-*.mjs` в `ci.yml:275,277` → `node --test dsh-gates-wiring ci-pins` | **1** | `12 tests / 10 pass / 2 fail`: `✖ P-03 CI executes each DSH verify gate in a run step, not a comment`, `✖ P-04 both DSH source-tree verify gates have CI steps` — ровно заявленный RED |
| 14 | Restore `ci.yml` из бэкапа → SHA + `git diff` + повтор | **0** | SHA `1BBAFDB3…4784` = pre-mutation = значение V-M0; `git diff --exit-code` = 0; `12/12 pass` |
| 15 | **Мутация:** `controller.engines.dsh` `^0.2.2-rc.5` → `0.2.1-rc.5` → `dsh-target`+`dsh-target-version` | **1** | `5 tests / 3 pass / 2 fail`: `✖ both delivered MyWork bundles declare the supported DSH range (D-02)`, `✖ P-01 …` |
| 16 | Restore манифеста → SHA + diff + повтор | **0** | SHA `E04E6860…8C45` = pre; `git diff` = 0; `5/5 pass`; web-манифест не тронут (`D305…73BF`) |
| 17 | **Мутация D-1:** `readDshSession` fallback → `const observeSession = undefined` + `pnpm … controller build` → `node --test tests/preflight.test.mjs` | **1** | build 0 (133 ms, lib 2.26 MB); `24 tests / 23 pass / 1 fail`: `✖ falls back to sessionQuery.observeSession on 0.2.2 and materializes + disposes the lease` |
| 18 | Restore `dsh-session.ts` + rebuild + повтор | **0** | src SHA `7E126907…1E71` = pre; `lib/index.js` SHA `6C9C257C…F6FA` **байт-идентичен** pre; `24/24 pass` |
| 19 | **Мутация:** убрать `'sessionController'` из `HOST_REQUIRED_SERVICES` (`index.ts:1721-1723`) + rebuild → preflight | **0 (!)** | `24/24 pass` — мутация **не краснеет** (Finding 3.2) |
| 20 | Restore `index.ts` + rebuild | **0** | src SHA `47FB4A30…E5A8` = pre; lib SHA `6C9C257C…F6FA` = pre; `24/24 pass` |
| 21 | **Мутация:** `selfCheck.start()` → `void selfCheck` в `packages/web/src/client/index.ts:277` + web build → preflight + web-board + web-attention | **0 (!)** | `86/86 pass` — мутация **не краснеет** (Finding 3.1) |
| 22 | Restore `client/index.ts` + web build | **0** | `git diff` = 0; `lib/index.js` `482D00C8…CB61A`, `lib/client.js` `ECF81C85…7A83` — **байт-идентичны** pre; `58/58 pass` |
| 23 | **Мутация task-24 на копии:** pristine-копия corpus → citation gate; затем снят маркер `01-MASTER-PLAN.md:292` в копии | **0 / 1** | pristine `PASS (scope=full)`; мутация `FAIL (1 findings)` ровно `retired-range-unmarked: 01-MASTER-PLAN.md:292` |
| 24 | Anchor-скрипт `.tmp/m1-review/anchors.mjs` (22 утверждения по target) | **0** | 22/22 CONFIRMED после ручной проверки 4 «ложных» срабатываний моего пробника (см. §4) |
| 25 | SHA256 четырёх canary из `p09-dsh-build/SUMMARY.md` | — | 4/4 совпали: `88718BD0…D2B2E` (web index), `56512B1B…6F981`, `F04CD210…CD127`, `041A2682…A4091` |
| 26 | `git -C <target> rev-parse/status/merge-base`; SHA256 `plugin-compatibility.ts` | **0** | HEAD `9c2670d3bc…`, dirty 0; removal-commit `0c23ad233d` — предок HEAD; модуль `3aaddccc…558f` = значение P-10 |
| 27 | `p15-gate.log` инспекция | — | `head=40c815e`, шаги `runtime, typecheck, build, smoke, tests, plan, ledgers`; `2707/2707, 0 fail/skip/todo`, `duration_ms 969376`; `GATE_EXIT=0`, `GATE_DURATION_S=1390.6`; plan `PASS`; ledgers `PASS (repository-only)` |
| 28 | `p15-gate-attempt3-failed.log` / `attempt4-failed.log` | — | attempt3: `2706/2705/1`, assertion `boundaries.test.mjs:891`; attempt4: `2628/2623/5`, `ENOENT …\.tmp\t08-attention-libs\packages\controller\package.json` — оба дефекта реальны |
| 29 | Гигиена: grep `compatibility.json`/`allow-version`; live-profile; secret-скан evidence; статусы | **1/0** | exemption-файлов нет; `Test-Path C:\Users\Dmitry\.dsh\profiles\web\compatibility.json` = `False`; 0 секрет-паттернов; все evidence-статусы `READY_FOR_REVIEW`/`DECIDED`, ни одного `PASS`-статуса |
| 30 | Cordis: root/controller/lock/web/`node_modules` | — | root devDep `4.1.0`; controller devDep `4.1.0`, peer `^4.1.0`; lock `@deepseek-ai/cordis@4.1.0` + `cosmokit@1.9.0`; web cordis не объявляет; installed `4.1.0` |
| 31 | Stale pins: `git grep "0.2.1-rc.5"` (README/manifests/scripts/.github/tests/*.md) | — | попадания только в `.work/analysis/2026-11-19/**` (исторический аудит); в активных файлах — 0 |
| 32 | Финал: `git status --porcelain`, SHA всех мутированных файлов | — | tracked-dirty **0**; `ci.yml 1BBA…`, `controller/package.json E04E…`, `dsh-session.ts 7E12…`, `web client/index.ts 68E8…`, `01-MASTER-PLAN.md B09D…` — все равны pre-mutation |

**Расхождения с числами авторов (мелкие, не дефекты продукта):**
- `p15-gate.md:6` — `GATE_DURATION_S=1390.7`, в логе `1390.6` (NIT 3.4).
- `p13-preflight.md:15` — «23/23»: лог `p13-preflight-test.log` действительно `23/23`, но §6-фикс добавил
  single-source тест, и текущий файл — `24/24` (§6 сам даёт `56/56`, что = 32+24). Историческое число, не ошибка.
- P-09: план требует «9/9 gates», исполнено 10 и это **раскрыто** в `SUMMARY.md` §4 — принимаю как documented equivalent.
- `p15-gate-attempt4.log` байт-идентичен `p15-gate.log` (attempt 5); реальный attempt-4 — `…-attempt4-failed.log` (NIT 3.3).

### 2.1. Доказательство восстановления дерева

Каждая мутация — backup в `.tmp/m1-review/`, restore через `Copy-Item`, SHA256 до/после:

| Файл | Pre-mutation SHA256 | После restore | `git diff` |
|---|---|---|---|
| `.github/workflows/ci.yml` | `1BBAFDB3…1324784` | равен | 0 |
| `packages/controller/package.json` | `E04E6860…FBD8C45` | равен | 0 |
| `packages/controller/src/dsh-session.ts` | `7E126907…622C1E71` | равен | 0 |
| `packages/controller/src/index.ts` | `47FB4A30…597E5A8` | равен | 0 |
| `packages/web/src/client/index.ts` | `68E874F7…2863882` | равен | 0 |
| `packages/*/lib/*.js` (rebuild) | controller `6C9C257C…C1E71`; web index `482D00C8…BC61A`, client `ECF81C85…187A83` | **байт-идентичны** | n/a (gitignored) |
| `.work/plan-v0.3/01-MASTER-PLAN.md` | `B09D6177…B7146FE5` | не мутировался (мутация — на копии) | 0 |

Итоговый `git status --porcelain`: tracked-изменений **ноль**; untracked — ровно pre-existing owner-dirs
(`.claude/`, старые `.work/evidence/*`, `p15-gate-attempt3.log`).

---

## 3. Findings

### 3.1 MAJOR — E-03 boot self-check не закреплён тестом; обязательная мутация P-16 зелёная

`packages/web/src/client/index.ts:269-279` (`apply()`, `createBoardBootSelfCheck` на `:273`,
`selfCheck.start()` на `:277`); тесты — `tests/preflight.test.mjs:286-338` — проверяют **только чистую функцию**
`createBoardBootSelfCheck` (mapping/401/throwing/hung/stopped), но не её вызов из mount.

**Что не так.** Мутация «убрать self-check из mount» (`selfCheck.start()` → `void selfCheck`) + пересборка web →
`node --test preflight web-board web-attention` = **86/86 pass, exit 0**. Ни один тест не замечает, что
capability-probe больше не выполняется. То же для второго прочтения «required-маркер»: удаление
`'sessionController'` из `HOST_REQUIRED_SERVICES` (`packages/controller/src/index.ts:1721-1723`) + rebuild →
preflight **24/24 pass**.

**Почему важно.** P-13 план требует негативный контроль «убрать required/self-check → тест красный», а P-16
(§«Проверка») прямо перечисляет «убрать required-маркер → красный» как условие приёмки M1. Сейчас E-03-путь
(F-07: capability-probe) и объявленный required-set можно удалить, не покраснев ни одним тестом: GUI вернётся к
«тихой пустой доске» — ровно тот отказ, ради которого писался §6D/E-03, а диагностика потеряет
`missing-required-service:sessionController`. Продуктовый код на HEAD корректен; дефект — в зубах
доказательства (класс V-M0 §3.1, но здесь без ложного docstring-обещания).

**Минимальный фикс** (без новой инфраструктуры, в write scope P-13):
1. один mount-level тест: вызвать `apply()` с fake-ctx/fetch-стабом и утверждать, что был `GET
   /api/mywork/v1/board/snapshot`, а 401 дошёл до репортёра (`console.error`/`state()`); либо source-guard в
   духе D-1 (`assert.match(source, /selfCheck\.start\(\)/)` внутри `apply()`);
2. `assert.deepEqual([...HOST_REQUIRED_SERVICES], ['sessionController','agents','commands','webServer','connection'])`
   и отдельный кейс «нет sessionController → `missing-required-service:sessionController`».
3. После фикса — delta-верификация (повторить обе мутации: обе должны стать RED).

### 3.2 MINOR — обязательный набор сервисов не закреплён: тест итерирует тот же экспорт

`tests/preflight.test.mjs:235-237` — `for (const service of HOST_REQUIRED_SERVICES)` (self-referential: список
уменьшился — проверок стало меньше); единственный жёстко заданный кейс отсутствующего сервиса — `connection`
(`:256-261`), `sessionController` в нём не участвует.

**Почему важно.** `HOST_REQUIRED_SERVICES` — продуктовое объявление E-03; его сокращение не ловится. Продукт при
этом остаётся fail-closed (mount отказал бы `session-service-missing`, а preflight сворачивает runtime-отказ),
т.е. это деградация диагностики/покрытия, не fail-open. Пересекается с 3.1(2), выделено отдельно, т.к. это
другой файл и другой механизм.

**Минимальный фикс.** Один `deepEqual` против литерального ожидаемого списка + кейс missing-sessionController.

### 3.3 NIT — `p15-gate-attempt4.log` — не attempt 4, а байтовая копия принятого attempt 5

`…/p15-gate-attempt4.log` SHA256 == `p15-gate.log` SHA256 (первая строка внутри: `attempt5 … head=40c815e`),
хотя имя говорит «attempt 4». Реальный неудачный attempt 4 сохранён как `p15-gate-attempt4-failed.log`
(2628/2623/5, ENOENT). Аналогично `p15-gate-attempt3.log` == `p15-gate-attempt3-failed.log` (attempt3, head=d31d411).
**Почему важно.** Читатель, открывший `attempt4.log`, увидит «успех attempt 5» и неверную атрибуцию; evidence-цепочка
дефектов держится только на `-failed`-файлах. Факты не искажены (все четыре файла консистентны по содержимому).
**Фикс.** Переименовать дубликаты (`p15-gate.log` копия) либо удалить `attempt4.log`/`attempt3.log` и оставить
`-failed` + принятый лог.

### 3.4 NIT — `p15-gate.md:6`: `GATE_DURATION_S=1390.7`, в логе `1390.6`

Расхождение 0,1 с. **Фикс.** Взять значение из лога или писать «≈1390.6».

### 3.5 NIT — `p13-preflight.md:15` («23/23») устарел относительно текущего файла (`24/24`)

Лог `p13-preflight-test.log` фиксирует 23/23 на момент прогона; §6-фикс добавил single-source тест, и §6 сам
даёт `56/56` (= boundaries 32 + preflight 24). **Фикс.** Пометка «на момент §1; после §6 — 24/24» (одна строка).

### 3.6 NIT — `p13-preflight.md:26` цитирует `observation.ts:17-49` как источник `observeSession`, метод — `index.ts:140`

`observation.ts:17-41` — тип возвращаемого lease (`SessionObservation`), `:44-49` — `SessionObservationOptions`;
сам метод `observeSession(sessionId, options)` — `packages/session-query/session-query/src/index.ts:140`.
Цитата верна для **формы** контракта, но не для точки вызова. **Фикс.** Уточнить оба анкора.

### 3.7 NIT — 0.2.2-fallback теряет `event.time`

`packages/controller/src/dsh-session.ts:431-436` материализует события как `{type, seq?, data?}`; платформенный
`SessionEvent` несёт ещё `time` (подтверждено фикстурами target). Сегодня ни один потребитель `readDshSession().events`
`time` не читает (`pageOf` работает с `follow`-фреймами), поэтому это не дефект поведения, но потеря поля
относительно inspect-формы/платформы. **Фикс.** Либо перенести `time` в `DshInspectedEvent` (optional), либо
зафиксировать в docstring, что поле сознательно не переносится.

---

## 4. Что проверено и сочтено корректным

1. **P-15 gate (главный claim).** `p15-gate.log`: `head=40c815e`, 7 шагов (`runtime/typecheck/build/smoke/tests/plan/ledgers`),
   `2707/2707 pass`, `0 fail/cancelled/skipped/todo`, `GATE_EXIT=0`; `plan citations PASS` с
   `version=0.2.2-rc.5 commit=9c2670d3b`; ledgers `PASS (repository-only)`. Совпадает с `p15-gate.md` §1
   (кроме 0,1 с, NIT 3.4). Коммит `62187cf` — docs-only (3 evidence-файла), поэтому гейт на `40c815e` покрывает код.
2. **Оба пойманных дефекта — реальны.** attempt3: `2706/2705/1`, единственный red —
   `boundaries.test.mjs:891` (`controller … must not import "../../../scripts/dsh-target.mjs"`). attempt4:
   `2628/2623/5`, `ENOENT …\.tmp\t08-attention-libs\packages\controller\package.json`.
3. **Fix bca7e4c (boundary-clean target derivation) имеет зубы и не ослаблен.** В `packages/controller/src/index.ts`
   остался только комментарий (`:1687`, слово `dsh-target.mjs`), импорта нет; в собранном `lib/index.js` —
   **0** вхождений; derived-константы равны single source (`tests/preflight.test.mjs:150-152`: `HOST_SUPPORTED_RANGE
   == SUPPORTED_RANGE`, `HOST_TARGET_VERSION == TARGET_VERSION`, `deepEqual` tested-set); `boundaries` 56/56.
4. **Fix 40c815e (attention fixtures) реален.** `tests/lib/attention-fixtures.mjs:77-80` копирует
   `package.json` вместе с `lib/index.js`; после **удаления** stale-snapshot свежий прогон создал все 4 манифеста
   (`contracts/controller/core/storage`) и прошёл `84/84`.
5. **Мутация (c) — comment-out CI-вызовов — теперь RED** ровно двумя названными тестами (10 pass/2 fail), restore
   SHA равен pre и равен значению V-M0 `1BBAFDB3…`, `git diff` пуст, повтор `12/12`.
6. **Мутация (d) — старый pin — RED**: `3 pass/2 fail` в `dsh-target`/`dsh-target-version`; restore SHA-равен.
7. **D-1 (truth check).** В target `packages/api/session-controller/src` метода `inspect(sessionId)` **нет**
   (только слова в docstring `skill-catalog.ts`), removal-commit `0c23ad233d` — предок HEAD, diff −147 строк;
   `observeSession` — `packages/session-query/session-query/src/index.ts:140` (возвращает caller-owned
   `SessionObservation` с `header/inheritedEventCount/events`, `observation.ts:17-41`). MyWork `readDshSession`
   (`dsh-session.ts:410-449`) предпочитает `inspect`, иначе `sessionQuery.observeSession(...,{projectionMode:'none'})`,
   материализует копию и **dispose'ит lease** в `finally` (`:445-448`); при отсутствии обоих — типизированный
   `DshSessionRefusal('runtime-unavailable')` (`:421-425`); 5 call sites переведены на helper (direct
   `.controller.inspect(` — 0 совпадений), mount возвращает `{registered:false, refusal:{code,reason,contractChange}}`
   с `session-reader-missing` (`:1372-1375`). Негативный контроль: удаление fallback + rebuild → `23/24`, red
   `✖ falls back to sessionQuery.observeSession on 0.2.2 …`; restore + rebuild — src SHA равен, lib **байт-идентичен**,
   `24/24`.
8. **≥10 anchor-claims W1/W2/W3 — 22/22 CONFIRMED** (после ручной проверки четырёх артефактов моего пробника):
   Node floor `>=24.9.0` (root + apps/cli); zod `4.6.6`/TS `^6.0.3`/`pnpm@11.28.5`; Cordis `4.1.0`, loader/include
   `1.1.0` (vendor); `engines.dsh` приоритетнее peers + refusal-payload + текст `dsh plugin allow-version`
   (`plugin-compatibility.ts`); bundle-skip в `loadProfileDirectory`; web boot-audit — 7 required entries,
   throw только при `required>0` (`boot-client.ts:25-33,128-133`); `SlotKind` включает `'hoc'` (`:101`);
   `sidebar.panellist` list/root + `main` keyed/root; 8 локалей + `ctx.provide('locale')`
   (`packages/client/locale/src/client/index.ts:588`); `RETIRED_BUNDLES` = schedule-bundle + agent-team-profile
   в `official-bundles`; `PROFILE_TEMPLATES.web` = base + web-app; `ON_DEMAND_BUNDLES` вывезен из app-boot;
   `requiredStartupEntryIds` включает `tool-executor-native/ptc` (`app-boot/index.ts:966`); `startup-diagnostics`
   с `captureStartupComposition`; session-controller call sites `create:306 list:281 follow:610 selectModel:316
   resolveAgent:130 cancel:526`; host services `agent:246 commands:263 tokenMeter:151 tools:128 webServer:445
   connection:123`; `WebRoute:52 / WebResourceRoute:68 / serveResource:675`; sessionQuery есть, official memory
   пакета нет.
9. **P-09 artifacts.** 4/4 canary SHA256 совпали с `SUMMARY.md`; target checkout чист, HEAD `9c2670d3bc…`,
   `build.log` = `10 passed, 0 failed … 371 client artifacts`; `install --frozen-lockfile` заявлен exit 0 (лог есть).
   Тег локальный `analysis-dsh-v0.2.2-rc.5`, это **раскрыто** автором (`SUMMARY.md:18`), версия/commit/PR-subject
   сходятся.
10. **P-10 admission.** Гейт проверяет HEAD и app-boot version **до** импорта (`verify-dsh-compatibility.mjs:34-45`);
    SHA256 импортируемого `plugin-compatibility.ts` = `3aaddccc…558f` — совпал с P-10 §4; локальной копии
    `evaluatePluginCompatibility` в репозитории нет (только вызовы + wiring-assert). Матрица 22 вердикта
    воспроизведена.
11. **P-11/P-13 host-contract.** `verify-dsh-host-contract` exit 0, 17/17 seams, 1 changed (`inspect` removed),
    «still mirrored»-список пуст; smoke монтирует/размонтирует и даёт ожидаемый REFUSED в тестовом контексте.
12. **P-12 Cordis.** root/controller devDep `4.1.0`, peer `^4.1.0`, lock `4.1.0`+`cosmokit 1.9.0`, web без cordis,
    installed `4.1.0`; `cordis-pins` в batch — зелёный. `pnpm view` (сеть) не воспроизводил — см. §5.
13. **P-14 i18n.** 156/156 web-suites; политика 8 локалей/`en`-fallback/`ru`-native в коде и тестах; ripple
    `web-board.test.mjs:351` соответствует 8-локальному payload.
14. **task-24 (MINOR/NIT V-M0).** Citation-гейт PASS repo+checkout; pristine-копия corpus PASS; снятие маркера
    `01-MASTER-PLAN.md:292` на копии → `retired-range-unmarked` ровно на этой строке, exit 1. Правило имеет зубы,
    real-tree не мутировался.
15. **Гигиена.** Ни `compatibility.json`, ни `allow-version`-grant в репозитории/профиле; 0 секрет-паттернов в
    evidence; все статусы — `READY_FOR_REVIEW`/`DECIDED`, `PASS`-статусов нет; stale `0.2.1-rc.5` — только в
    историческом `.work/analysis/2026-11-19/**`; tracked-дерево после всех мутаций чисто.

---

## 5. Невоспроизводимые утверждения отчёта

| Утверждение | Почему не воспроизведено | Что проверено вместо |
|---|---|---|
| `p12` §1: `node pnpm.mjs view @deepseek-ai/cordis versions` → `4.1.0` (реестр npm) | нет сети/registry-доступа в этой сессии | installed `node_modules/@deepseek-ai/cordis/package.json` = `4.1.0`; lock `@deepseek-ai/cordis@4.1.0`; peer/devDep совпадают |
| `p09` §2: checkout «exact tag `dsh-v0.2.2-rc.5`» | локальный источник (clone of local repo) не имеет upstream-тега `dsh-v0.2.2-rc.5`; есть `analysis-dsh-v0.2.2-rc.5`; GitHub-fetch не выполнялся (раскрыто автором) | `git rev-parse` = `9c2670d3bc…` (совпадает с `TARGET_COMMIT`), release-PR subject, версии root/app-boot/cli `0.2.2-rc.5`, 4 canary SHA |
| `p09` §3: «полный DSH build 9/9 gates» (текст плана P-09) | исполнено 10 гейтов 0.2.2 (`build.log`) — documented equivalent | `build.log`: `10 passed, 0 failed, 0 skipped in 459.72s`, `371 client artifacts` |
| `p15-gate.md:6`: `GATE_DURATION_S=1390.7` | лог: `1390.6` | значение лога (NIT 3.4) |
| `p13-preflight.md:15`: preflight `23/23` | текущий файл — `24/24` (добавлен single-source тест §6) | `p13-preflight-test.log` = 23/23 на момент среза; §6 `56/56` = 32+24 соответствует текущему |
| `p15-gate-attempt4.log` как «attempt 4» | файл байт-идентичен `p15-gate.log` (attempt 5) | `p15-gate-attempt4-failed.log` (2628/2623/5, ENOENT) — реальный дефект |
| `p11` §1: callable-level process proof для каждого seam | не достигнуто и **раскрыто** автором (in-process boot ждёт launcher `cmdlineArgs`) | structural-уровень 17/17 + process boot/dump с exit 0 |
| `p15` §4.1: GitHub-runner CI | dispatch не выполнялся (раскрыто) | локальный полный гейт `GATE_EXIT=0` + parse-тесты CI |
| V-M0 §3.5 (p01/p02/p04): три утверждения без лога | автор сам пометил «single-run, log not preserved» (task-24) | пометки присутствуют; повторно не проверял (историческое) |

---

## 6. Что осталось непроверенным и почему

1. **Полный `pnpm run check` не перезапускал** — 23+ мин, запрещено инструкцией; проверял консистентность лога
   (totals/шаги/`GATE_EXIT/HEAD`). Риск: лог мог быть отредактирован; косвенно — все ключевые шаги воспроизведены
   отдельно, а `62187cf` docs-only.
2. **Полный workspace typecheck/build не перезапускал** — шаги `typecheck`/`build` гейта проверены только по логу;
   я пересобирал лишь controller и web (в мутациях) — оба rebuild детерминированы (SHA совпал).
3. **GitHub Actions не диспатчился** — нет разрешения/сети; P-04-проводка доказана parse-тестами и локальным
   запуском скриптов.
4. **Upstream-тег/подпись `dsh-v0.2.2-rc.5`** — offline; provenance ограничен локальным тегом `analysis-dsh-*`.
5. **Callable-level вызовы seam-методов внутри launcher-composed host** — требуют staging-профиля (P-17/P-19,
   вне M1); P-11 сам это честно ограничивает.
6. **Рендеринг web fail-state в панели** — `BoardPanel`/`view.ts` вне write scope P-13, отнесено к P-25/P-28 (M4,
   вне M1 по границам задачи); зафиксировано как contamination/известная граница, не как дефект M1.
7. **Live-профиль** — только `Test-Path compatibility.json` (читающий, без изменений); staging-home и его
   exemptions не инспектировал (P-17).
8. **MAJOR 3.1 не исправлял** — я read-only; фикс и delta-верификация (обе мутации должны покраснеть) — за
   автором/P-13. До этого M1 остаётся `PASS WITH FINDINGS`, а не принятым.
9. **Совместимость будущих версий** (`0.2.2-rc.6`, `0.2.3*`) — политика, не evidence; проверено лишь что гейт
   маркирует их `accepted-untested (policy, not evidence)`.

---

**Границы вердикта.** Staging (P-17/P-19), cutover (P-23+), M4-заимствования (P-25+) и полный `check` вне M1 не
оценивались и в счёт findings не входят; contamination в M1-evidence не обнаружена (p17-файлы лежат отдельно,
в гейт-лог не попадают). Приёмка — за owner: этот файл — evidence, не acceptance.
