# Шаг 6 «Воркер в продакшене» — независимое ревью слайса (режим review)

**Роль:** независимый ревьюер (read-only по дереву; единственный записанный файл — этот).
**База:** `main` `acb9f1da543d1dfb0a828849b8d27c4a413dee2c` (слайс не закоммичен).
**Базовый замер:** дерево **сдвинулось во время ревью** (см. ниже): на старте — 19 грязных путей, в 12:19–12:21 Lead добавил дельту (4 файла), стало 21 (22-й путь — этот отчёт). Исходники не двигались после 12:21:31; все замеры ниже помечены ревизией:
- **R1** — дерево 19 путей, собранный бандл `packages/controller/lib/index.js` sha256 `f754a316…` (12:07);
- **R2** — дерево 21 путь, бандл пересобран (sha256 `5ff8a2de…` на 12:24, регион жизненного цикла байт-в-байт тот же — проверено повторным прогоном `make-mutants.mjs`).

---

# Дельта-проход R3→R4 (verify-fixes)

**Ревизия R4:** дерево 23 пути, HEAD `acb9f1d`, бандл `packages/controller/lib/index.js` sha256 `e2cc877cc994df05717cb340a1db8c72b0dd88f1580ff95b42461850df6b38d8` (12:52:19). Изменено после R3: `app.ts` (12:51:44), `index.ts` (12:51:55), `scheduler-events.ts` (12:51:55), `tests/start-race.test.mjs` (12:52:09), `tests/attempt-launch.test.mjs` (12:52:34). Полный гейт Lead'а шёл параллельно: три раза подряд `node --test` отказывал на `missing build output` (`tests/lib/fixtures.mjs:35`) — это среда, и она же объясняет «одиночное падение R3» (см. Д6).

## Д5. Вердикт дельта-прохода

**FIXES VERIFIED** — F12, F13 и F14 закрыты и подтверждены независимыми замерами (проба гонки воспроизводит сценарий заново и теперь видит живую композицию; якорь `settle` — `service.ts:989`; `liveAttemptRuntime` экспортирован и покрыт невакуумным тестом), F15 принят владельцем как названное поведение. Новых дефектов в правках не найдено; остаются два названных наблюдения (Д6): мутант `catch-prefix` по-прежнему ненаблюдаем по построению, и «падение на уровне файла» — эффект параллельной сборки, а не слайса.

## Д6. Findings дельта-прохода

| # | Severity | Finding → вердикт | Доказательство |
|---|---|---|---|
| F12 | MAJOR → **VERIFIED** | `unwind()` сбрасывает флаг после `clearComposition()` (`app.ts:1301-1307`), то есть флаг и композиция больше не расходятся. **Проба ревьюера (`probe-race-started.mjs`) на R4:** `afterRace={"store":"closed","admitting":false}` → `secondStart=resolved state={"store":"open","admitting":true}` → «the second start composed a live controller» (на R3 было `store=closed`). Сценарий воспроизведён и как ассерт: `tests/start-race.test.mjs:99-115` (сразу после гонки, **без** подготовительного `stop()`, требует `store`/`lease`/`admitting`/пять подсистем), затем `stop()` и durable-проверки (`:117-128`). Единственные вызывающие `unwind()` — `shutdownOnce()` из `start()`-catch и `stop()`; другого пути, где флаг должен остаться `true`, нет | проба + `start-race` 3/3 |
| F13 | MINOR → **VERIFIED** | `service.ts:989` — `async settle(command: AttemptSettlementCommand)`; текст `owner` обновлён: «settling through `saga.settle`, declared at `packages/execution/src/service.ts:989`» (`scheduler-events.ts:132-135`). Сплошной скан всех 24 прозаических якорей инвентаря не нашёл других устаревших: два «SUSPECT» — это диапазон `service.ts:511-527` и цитата докстроки `team-state.ts:69`, оба намеренные | скан + чтение |
| F14 | MINOR → **VERIFIED** | `liveAttemptRuntime` экспортируется (`index.ts:446`), тест `attempt-launch.test.mjs:224-282` невакуумен: фейковый registry записывает kind (все — `agent-runtime`), фейковый рантайм пишет вызовы; проверены `runId` из запроса, `workspacePath = worktree.path` (`C:/work/tree`, а не общий checkout), `scope.agentPreset`, `outcome=completed`, `sessionId`; `kinds.length >= 2` доказывает резолв **на каждый вызов**, а не однократно при сборке | `attempt-launch` 13/13 |
| F15 | NIT → **принято владельцем** | второй `admit` во время отказавшего запуска получает `reused/ALREADY_LAUNCHED` — названное поведение (метка берётся до чтения строки, это и есть правка F1); отказ виден в первой записи | решение Lead'а, отчёт слайса |
| — | наблюдение | мутант `catch-prefix` (порядок `started = false` относительно unwind) на R4 по-прежнему **зелёный** (3/3): с цепочкой жизненного цикла конкурентный `start()` либо ждёт её, либо встаёт в очередь и композирует **после** unwind — порядок внутри `catch` стал подстраховкой и ненаблюдаем через публичный API. Не дефект; пин на него не нужен | `mutant-r3/start-race-catch-prefix.test.mjs` на бандле `e2cc877c…` |
| — | среда | «падение на уровне файла» (0.5–0.9 ms, `tests 1 / pass 0 / fail 1`) — это `Error: domain tests: missing build output: …; run "pnpm run build" first` из `tests/lib/fixtures.mjs:35`, когда `pnpm run build` Lead'а в этот момент пересобирает пакет. Наблюдено в R3 один раз и в R4 три раза подряд, затем 26/26. Уточняет запись R3: **не флак слайса**, а конкуренция с параллельной сборкой | полный текст ошибки R4 |

## Д7. Проверенные команды дельта-прохода R3→R4

| команда | exit | наблюдение |
|---|---|---|
| `node .tmp/review-step6/probe-race-started.mjs` | 0 | `afterRace={"store":"closed","admitting":false}`; `secondStart=resolved state={"store":"open","admitting":true}` — F12 закрыт пробой ревьюера |
| `node --test … "tests/start-race.test.mjs" "tests/attempt-launch.test.mjs" "tests/scheduler-events.test.mjs"` | 0 | **26/26**, `fail 0` (13 + 3 + 10); прогон сделан после того, как сборка Lead'а устоялась (3 отказа подряд по `missing build output`, затем успех) |
| `node .tmp/review-step6/make-mutants-r3.mjs` | 0 | мутанты пересобраны контентно против бандла `e2cc877c…` |
| `node --test … mutant-r3/start-race-stop-prefix.test.mjs` | 1 | FAIL «the stop waited for the start, so nothing is composed» (2 pass / 1 fail) |
| `node --test … mutant-r3/start-race-full-prefix.test.mjs` | 1 | FAIL там же (2 pass / 1 fail) |
| `node --test … mutant-r3/start-race-catch-prefix.test.mjs` | 0 | 3/3 — ненаблюдаемый мутант (см. Д6) |
| `git rev-parse HEAD` | 0 | `acb9f1d…` — не менялся |
| сплошной скан якорей `packages/…ts:NNN` в `scheduler-events.ts` | — | 24 уникальных якоря: все файлы существуют, строки в диапазоне; устаревших (кроме исправленного F13) нет |

## Д8. Что осталось непроверенным в R4

- `tests/worker-production.test.mjs` в R4 не прогонялся (не менялся с R3, где дал 7/7); заявленные Lead'ом 33/33 по четырём файлам сходятся с моими 26/26 + 7/7.
- Полный набор, сборка, typecheck, `smoke`, `check:plan` — гейт Lead'а.
- `apply()` целиком с `attemptRuntime: 'live'` (строка → registry → порт) по-прежнему не покрыт тестом: F14 закрывает сам порт `liveAttemptRuntime` юнит-тестом, но не проводку строки (в R3 это и было сформулировано как «живая половина тумблера»; сейчас — половина закрыта, интеграция строки остаётся за гейтом/развёртыванием).

---

# Дельта-проход R2→R3 (verify-fixes)

**Ревизия R3:** дерево 23 пути (исходники + `01-MASTER-PLAN.md`), бандл `packages/controller/lib/index.js` sha256 `99fa3d93e679088d6b5893ac59c66c3d5334e9b222fa049c6834359c3214ae59` (12:38:48), HEAD по-прежнему `acb9f1d`. Изменения после R1/R2: `index.ts` (тумблер), `attempt-launch.ts` (метка дедупа), `app.ts` (порядок `start()`/`stop()` + формат), `scheduler-events.ts` (`owner`), `tests/{attempt-launch,start-race,worker-production}.test.mjs`, `tests/lib/attempt-fakes.mjs`, `FREEZE-worker.md` §7 (v2), `01-MASTER-PLAN.md`.

## Д1. Вердикт дельта-прохода

**FIXES PARTIALLY VERIFIED** — одиннадцать находок R1 закрыты по замеру (F1, F2, F3, F4, F6, F7, F8, F9, F10 — VERIFIED; F5 — PARTIAL и записана как принятое решение), но правка жизненного цикла оставила **новый MAJOR (F12)**: после гонки «успешный `start()` + конкурентный `stop()`» приложение считает себя запущенным, и следующий `start()` отвечает успехом, ничего не поднимая (замерено пробой). Плюс два MINOR (F13, F14) и один NIT (F15).

## Д2. Проверенные команды дельта-прохода

| команда | exit | наблюдение |
|---|---|---|
| `node .tmp/review-step6/probe-dedup.mjs` | 1 (ожидаемо) | `runsBeforeRelease=0 runAttemptCalls=1`; `a=launched`, `b=reused/ALREADY_LAUNCHED`. Проба написана на **дефект** R1 (`assert.equal(runs.length, 2)`), поэтому её падение и есть доказательство починки F1 |
| `node .tmp/review-step6/probe-race-started.mjs` | 0 | `afterRace={"store":"closed","admitting":false}`; `secondStart=resolved state={"store":"closed","admitting":false}` → **F12 замерен** |
| `node .tmp/review-step6/make-mutants-r3.mjs` | 0 | мутанты собраны контентно против бандла `99fa3d93…` |
| `node --test … "tests/start-race.test.mjs"` | 0 | 3/3; три повторных прогона подряд — 3/3 каждый |
| `node --test … mutant-r3/start-race-stop-prefix.test.mjs` | 1 | FAIL на новой проверке (`:99`): `app.store` — открытый `SqliteStore`, ожидался `undefined` |
| `node --test … mutant-r3/start-race-catch-prefix.test.mjs` | 0 | 3/3 **pass** — мутант порядка `started = false` по-прежнему не ловится (см. Д3/F2) |
| `node --test … mutant-r3/start-race-full-prefix.test.mjs` | 1 | FAIL: `the stop waited for the start, so nothing is composed` |
| `node --test … "tests/attempt-launch.test.mjs"` | 0 | 12/12, включая «the live runtime is off unless the profile asks for it, and a typo is refused» и «the launch names the seams a deployment did not provide» |
| `node --test … "tests/worker-production.test.mjs"` | 0 | 7/7: `failed-run: event=agent.failed state=failed`, `no-session: event=<absent>`, `context-refused: code=ADAPTER_UNAVAILABLE event=agent.failed runs=0` |
| `git diff --stat acb9f1d -- packages/contracts '*package.json' pnpm-lock.yaml` | 0 | пусто — границы держатся |
| чтение `^import` бандла | — | только `@deepseek-ai/cordis` + `node:*` |
| `Select-String tests\*.mjs -Pattern attemptRuntime` | — | 5 ассертов, все на `attemptRuntimeEnabled`; путь `apply(… 'live')` не прогоняется ни одним тестом (F14) |
| проверка якорей: `attempt-launch.ts:90/91`, `worker.ts:628`, `service.ts:960` | — | 90/91 — строки соответствий (в коде), `worker.ts:628` — `async function refuse(`, `service.ts:960` — **комментарий**, `settle` объявлен на `:989` (F13) |

## Д3. Findings дельта-прохода

| # | Severity | Finding → вердикт | Доказательство |
|---|---|---|---|
| F3 | BLOCKER → **VERIFIED** | тумблер реализован: `Config.attemptRuntime` (`index.ts:394-405`), `attemptRuntimeEnabled` с `TypeError` (`:407-421`), ленивый `liveAttemptRuntime` через Proxy поверх registry (`:423-455`), `apply` передаёт `attemptRun` только при `'live'` (`:487-495`). Kind и регистрация совпадают: `DSH_AGENT_RUNTIME_KIND='agent-runtime'` (`dsh-session.ts:89`), `mountDshRuntime` регистрирует под ним сам порт (`:785-790`), а Proxy возвращает `start/resume/status` — ровно те члены, которые зовёт `attempt-run.ts` | 12/12 тестов, 5 ассертов + TypeError; ленивость оправдана: строка монтирует рантайм **после** `app.start()` |
| F1 | MAJOR → **VERIFIED** | метка ставится до первого `await` (`attempt-launch.ts:440`), все восемь отказных путей снимают её через `abandon` (`:442-445`, `:449,458,474,482,490,498,513,523`), прогон снимает в `finally` (`:597-599`) | probe-dedup: `runAttemptCalls=1`, второй вызов — `reused/ALREADY_LAUNCHED` |
| F2 | MAJOR → **VERIFIED** (с оговоркой) | новый ассерт «сразу после `allSettled` композиция снята» (`start-race.test.mjs:99`) ловит мутанта: `stop-prefix` краснеет именно на нём; `full-prefix` краснеет; сценарий падающего `start()` (`:128-155`) закрывает вторую половину замороженного требования. **Оговорка:** мутант `catch-prefix` (порядок `started = false` относительно unwind) по-прежнему зелёный, но теперь **ненаблюдаем по построению**: конкурентный `start()` при `started === true` ждёт `lifecycleChain` и не композирует во время unwind, а при `started === false` встаёт в очередь за падающим запуском и композирует уже после `unwind()`. Порядок стал подстраховкой, а не несущей конструкцией | три мутанта, см. Д2 |
| F4 | MINOR → **VERIFIED** | `.tmp/runtime-composition/FREEZE-worker.md` §7 «Дельта v2» записывает фальсификацию дизайна (A1–A6) и дельту ревью по каждому F1–F11 + пин-сдвиги миграции | §7.1, §7.2 прочитаны |
| F5 | MINOR → **PARTIAL** | защита не-`worker` решений внесена: `if (admission.kind !== 'worker') return { ok: true }` (`attempt-launch.ts:378`), `unrouted`-запись review-пути сохраняется. Вторая половина находки (при отказе pre-check решение не попадает в кольцо `admissionRouting`) осталась — но теперь это **принятое и записанное** решение дизайна (FREEZE §7.1.3), а не незамеченное расхождение | код + FREEZE §7.1.3 |
| F6 | MINOR → **VERIFIED** | `attempt-launch.ts:572-589`: `event` объявляется только если `completed` **и** `sessionId` есть **и** `bind` удался; E2E пинит отсутствие поля (`'event' in launched === false`) | 7/7 worker-production |
| F7 | MINOR → **VERIFIED** | `owner` называет место перехода (`bind` с `resource: 'idle'`; `Worker.refuse` → `saga.settle`), а про `at` прямо сказано, что это якорь соответствия (`scheduler-events.ts:120-137`); якоря остались литерально верными | код + прогон scheduler-events (R1) |
| F8 | MINOR → **VERIFIED** | добавлены три сценария: падающий прогон, `completed` без сессии, отказ контекст-порта | 7/7 worker-production |
| F9 | MINOR → **VERIFIED как записанный долг** (не закрыт правкой) | **R-68** (`01-MASTER-PLAN.md:576`) называет ровно то, что нашло ревью: гейт-порт и sink собираются только тестами, `attemptGates` — инъектируемая опция | план §16 |
| F10 | NIT → **VERIFIED** | `app.ts:200` — запись `artifact-retention` снова отдельной строкой; блок `createAttemptLaunch({` выровнен; замыкание стока на своей строке | чтение файла |
| F11 | NIT → принято (без изменений) | ключ `'attempt-worktree'` литералом оставлен; F-63b подтверждён прогонами R2 | см. R1-раздел |

### Новые дефекты, внесённые/оставленные правками

**F12 — MAJOR — после гонки «успешный `start()` + конкурентный `stop()`» флаг `started` остаётся `true`, и следующий `start()` отвечает успехом, ничего не поднимая.**
`packages/controller/src/app.ts:1311-1316` (`shutdownOnce()` не сбрасывает `started`), `:1425`/`:1439` (`start()` выставляет и пере-выставляет `started = true`), `:1671-1688` (`stop()` выставляет `started = false` **до** ожидания цепочки).
**Что не так (замерено, `probe-race-started.mjs`):** `stop()` сбрасывает флаг, затем `start()` пере-выставляет его после `await turn` и композирует; `stop()` дожидается очереди и снимает композицию — но флаг уже никто не сбрасывает. Состояние после гонки: `store=closed`, `admitting=false`, `started=true`. Следующий `start()` попадает в ветку `if (started)`, ждёт разрешённую цепочку, видит `started === true` и **возвращает успех**: `secondStart=resolved state={"store":"closed","admitting":false}`.
**Почему важно:** это ровно тот класс, который F2/R-59 закрывают («второй вызывающий должен узнать правду»), и тот сценарий, который называет первый тест `start-race` («what an operator does next»). Тест его не видит, потому что перед перезапуском делает лишний `app.stop()`, сбрасывающий флаг.
**Минимальная правка:** сбрасывать `started` там, где завершается unwind (`shutdownOnce()`: `teardown ??= unwind().finally(() => { teardown = undefined; started = false })`, либо в `finally` у `stop()` после `await shutdownOnce()`); плюс ассерт в `start-race`: сразу после гонки `await app.start()` обязан поднять композицию.

**F13 — MINOR — прозаический якорь продюсера `agent.failed` указывает на комментарий.**
`packages/controller/src/scheduler-events.ts:132-135`: «settling through `saga.settle` at `packages/execution/src/service.ts:960`». На `service.ts:960` — комментарий, `settle` объявлен на `service.ts:989`.
**Почему важно:** это тот самый «rot» якоря, против которого написан пин; машинная проверка ре-деривит только `at`, прозу `owner` не проверяет.
**Минимальная правка:** заменить на `service.ts:989` (и, если нужны зубы, распространить `ANCHOR_PATTERN`-проверку на `owner`).

**F14 — MINOR — живая половина тумблера не покрыта тестом.**
`packages/controller/src/index.ts:423-455` (`liveAttemptRuntime`, не экспортируется), `:487-495`. Все пять ассертов проверяют только `attemptRuntimeEnabled`; ни один тест не вызывает `apply` с `attemptRuntime: 'live'`, поэтому Proxy (резолв kind `agent-runtime`, маппинг `start/resume/status`, поведение без адаптера) проверен только чтением.
**Почему важно:** это и есть деливерабл F3; ошибка в маппинге членов проявится лишь в развёртывании с `'live'`, то есть на платном пути.
**Минимальная правка:** экспортировать `liveAttemptRuntime` и покрыть юнит-тестом с фейковым registry (ленивость, `this`, типизированный отказ без адаптера).

**F15 — NIT — второй `admit` во время отказавшего запуска читает `reused/ALREADY_LAUNCHED`.**
`packages/controller/src/attempt-launch.ts:426-445`: метка ставится до чтения строки, поэтому пока первый вызов не отказал (например, `NO_WORKTREE`), второй получает «уже запускается» — хотя ничего не запускалось, и `stats().reused` считает запуск, которого не было. Отказ виден в первой записи, данные не теряются.
**Минимальная правка:** не обязательна; при желании — уточнить причину («the first launch of this attempt has not decided yet»).

### Наблюдение среды (не дефект слайса)
Первый прогон `tests/start-race.test.mjs` в R3 упал **на уровне файла** (`tests 1 / pass 0 / fail 1`, 0.52 ms — до тел тестов), три последующих прогона подряд — 3/3. Совпадение по времени с полным гейтом Lead'а (`pnpm run build` / `run-tests`) даёт наиболее вероятную причину — конкуренцию за общий scratch-каталог/сборку; отдельно не воспроизвелось. Стоит проверить, не было ли такого же одиночного падения в полном прогоне Lead'а.

## Д4. Что подтверждено в R3 (сверх вердиктов по находкам)

- Границы: `packages/contracts/**`, `package.json`, lockfile — без изменений; бандл контроллера по-прежнему только `@deepseek-ai/cordis` + `node:*`.
- Тумблер по умолчанию выключен и **не включает проводку**: `attempts.missing` без рантайма — `['run','isolation','context']`, с рантаймом — `['isolation','context']` (12/12).
- `precheck` по-прежнему не нарушает свойство критерия 2 (закрытый гейт — ни чтения, ни записи; `deferred` остаётся за маршрутизацией) — код не менялся, поведение подтверждено тестом W-E2E «a closed gate…» (7/7).
- Порядок `claim → prepare → materialize → run → settle`, `runId = attemptRunId(attemptId)`, последовательный повтор `reused/ATTEMPT_TERMINAL` — без изменений и зелёные (7/7).
- F-63b после правок миграции: `instance-migration` 7/7, `app-store` 3/3, `allocator-recovery` 4/4 (замеры R2), адопция по имени журнала после потери books — тест в `app-store`.

---

## R1-проход (историческая ревизия; всё ниже относится к дереву 19–21 пути, бандлы `f754a316…`/`5ff8a2de…`)

## 1. Вердикт

**FAIL** — критерии 2, 4, 5 (первая половина) и границы закрыты замерами, но: замороженный деливерабл §1.4 FREEZE (тумблер `attemptRuntime`) отсутствует полностью (F3, BLOCKER), инвариант «одна попытка — один запуск» не атомарен: две конкурентные `launch` дают два `runAttempt` (F1, MAJOR, замерено), а регрессионный тест R-59 не падает ни на одной из двух половин той правки, которую он пинует (F2, MAJOR, замерено тремя мутациями). После закрытия F3 и F1/F2 остаток — MINOR/NIT.

---

## 2. Проверенные команды

| команда | exit | наблюдение |
|---|---|---|
| `git rev-parse HEAD` | 0 | `acb9f1d…` — база не сдвинулась, слайс весь в рабочем дереве |
| `git status --porcelain` | 0 | R1: 19 путей; R2: 21 (добавлены `tests/app-store.test.mjs`, `tests/instance-migration.test.mjs` — дельта Lead'а) |
| `git diff --stat acb9f1d -- packages/contracts` | 0 | пусто — контракты не тронуты |
| `git diff --stat acb9f1d -- '*package.json' pnpm-lock.yaml` | 0 | пусто — новых зависимостей нет |
| чтение первых 8 строк бандла | — | только `@deepseek-ai/cordis` + `node:*` — граница контроллера держится |
| `node --test --test-isolation=none "tests/worker-production.test.mjs"` | 0 (R1 и R2) | 4/4; напечатано `order=["claim","git.resolveHead","worktrees.prepare","worktrees.prepare","worktrees.resolve","context.materialize","runtime.run","settle"]`, `runId=mywork-attempt-attempt-scheduler-claim:T-1:r1:Neo-1`, `binding=[{…,"resource_state":"idle","resource_producer":"instance-lifecycle"…}]`, `repeat=reused/ATTEMPT_TERMINAL` |
| `node --test --test-isolation=none "tests/scheduler-events.test.mjs"` | 0 (R1) | 10/10, включая лексический скан `.kick(` с положительным контролем |
| `node --test --test-isolation=none "tests/start-race.test.mjs"` | 0 (R1) | 2/2 |
| `node .tmp/review-step6/make-mutants.mjs` (мутанты в `.tmp`, дерево не тронуто) | 0 | собраны `prefix-stop`, `prefix-catch`, `prefix-full` |
| `node --test … .tmp/review-step6/mutant/start-race-prefix-stop.test.mjs` | 0 | 2/2 **pass** — мутация не поймана |
| `node --test … .tmp/review-step6/mutant/start-race-prefix-catch.test.mjs` | 0 | 2/2 **pass** — порядок `started = false` не пойман |
| `node --test … .tmp/review-step6/mutant/start-race-prefix-full.test.mjs` | 1 | FAIL `no store survives the race` — зубы есть только у полного отката |
| `node .tmp/review-step6/probe-dedup.mjs` | 0 | `runAttemptCalls=2`, оба записи `launched` (барьер держал обе `launch()` до `inFlight.add`) |
| `node .tmp/review-step6/probe-anchors.mjs` | 0 | проза/строчный/блочный комментарий — `code=false`; код и строковый литерал — `true`; живой якорь `attempt-launch.ts:90` проходит |
| `node --test … "tests/instance-migration.test.mjs"` | **1** (12:19, до дельты) | FAIL на строке 345: `the canonical migration set must be gapless from version 1; found 12 where 11 was expected` |
| `node --test … "tests/instance-migration.test.mjs"` | 0 (12:22, после дельты) | 7/7 |
| `node --test … "tests/allocator-recovery.test.mjs"` | 0 (R1) | 4/4, включая «composition root recovers its numbers after the book is lost» |
| `node --test --test-isolation=none "tests/worker-production.test.mjs" "tests/app-store.test.mjs" "tests/allocator-recovery.test.mjs"` | 0 (R2, финальный замер) | **11/11**, `fail 0`; бандл до и после прогона `sha256=5ff8a2de…` (не двигался); в `app-store` зелёным идёт «losing registry.sqlite adopts every allocated migration, including review_claim, from the controller journal» — прямое доказательство адопции F-63b |
| промежуточные прогоны во время `pnpm run build` Lead'а | 1 | `Error: … missing build output: packages/execution/lib/index.js …` — **среда**, не дефект (выходы пакетов временно отсутствовали); в находки не вынесено |
| `grep -r attemptRuntime packages` | — | ровно одно вхождение: комментарий `app.ts:403`; `interface Config` (`index.ts:387-390`) содержит только `diagnostics` |
| `grep -r "createArtifactGateSink\|createAttemptGatePort"` | — | вызовы только в `tests/gates-*.test.mjs`; в продакшн-композиции — ни одного |
| полный набор тестов / `pnpm -r run build` | не запускал | по заданию это гейт Lead'а; во время работы видел, как Lead пересобирает дерево (lib-выходы пакетов исчезали/появлялись) |

---

## 3. Findings

### F3 — BLOCKER — замороженный тумблер `attemptRuntime` отсутствует
`packages/controller/src/index.ts:387-390` (`Config` = только `diagnostics`), `packages/controller/src/index.ts:397-449` (`apply` не строит `createAttemptRunPort` и не передаёт `attemptRun`), при этом `packages/controller/src/app.ts:403` утверждает: «the row that does builds the live port behind the deployment's own switch, default off (`index.ts`, `attemptRuntime`)».
**Что не так:** `attemptRuntime?: 'off' | 'live'` из FREEZE §1.4 (и §2.2 дизайна) не реализован нигде: во всём `packages/*/src` слово `attemptRuntime` встречается один раз — в этом самом комментарии. Строка не умеет включить живой порт; живой путь достижим только если развёртывание само инжектит `attemptRun`.
**Почему важно:** это (а) названный деливерабл критерия 5 («живой рантайм за тумблером») и §1.4 контракта, (б) документ в `app.ts` ссылается на переключатель, которого нет, — то есть код лжёт о развёртывании, (в) отклонение не записано ни в один отчёт (дельта-фриза нет).
**Минимальная правка:** добавить в `Config` `attemptRuntime?: 'off' | 'live'` (дефолт `off`) и в `apply` при `'live'` строить `createAttemptRunPort({ runtime })` из смонтированного `mountDshRuntime` и передавать как `attemptRun`; либо — если владелец решил тумблер не делать — записать это дельта-фризом в отчёт слайса и убрать/переписать комментарий `app.ts:403`.

### F1 — MAJOR — дедуп запуска не атомарен: две конкурентные `launch()` одной попытки доходят до `runAttempt`
`packages/controller/src/attempt-launch.ts:421` (проверка `inFlight.has`), `:494` (`await graph.get`), `:503` (`await identityOf`), `:532` (`inFlight.add`).
**Что не так:** идентификатор попытки попадает в набор **после двух `await`**. Замерено (`probe-dedup.mjs`): два вызова `launch()` одного `attemptId`, оба прошли проверку, оба вызвали `runAttempt` (`runAttemptCalls=2`), обе записи — `launched`. Замороженное правило 3 и заявление дизайна «повторный `admit` … не вызывает `runtime.run` второй раз» верны только для **последовательного** повтора (его и меряет W-E2E).
**Почему важно:** сток вызывает `launch` без ожидания (`runtime.trackWork`, `app.ts:1175-1181`), поэтому второй `admit` того же решения может прийти, пока первая попытка в полёте. С реальным воркером второй `runAttempt` идемпотентно перезаявляет claim, видит попытку живой, идемпотентно принимает уже зарегистрированный worktree и вызывает `runtime.run` с тем же `runId`; `DshSessionAdapter.start` (`packages/controller/src/dsh-session.ts:536-552`) **не отказывает** повторному запуску (создаёт сессию безусловно) — то есть получается вторая живая сессия и второй агент в одном worktree. Это ровно тот отказ, ради предотвращения которого модуль и написан («a double session is the failure this seam exists to prevent», `attempt-launch.ts:30-34`).
**Минимальная правка:** занимать `attemptId` в `inFlight` сразу после проверки гейта и дедупа (до первого `await`), а весь остаток тела обернуть в `try/finally`, снимающий метку; добавить тест «две одновременные `launch()` одного `attemptId` → ровно один `runAttempt`».

### F2 — MAJOR — регрессионный тест R-59 не падает ни на одной из двух половин правки
`tests/start-race.test.mjs:88-101` (после `await Promise.allSettled([starting, stopping])` нет проверки состояния — она делается только после ещё одного `app.stop()`), `packages/controller/src/app.ts:1643-1648` (правка порядка), `packages/controller/src/app.ts:1410` (`if (started) return` — замороженная форма «вернуть тот же промис незавершённого `start()`» так и не сделана).
**Что не так:** замерено на трёх мутантах собранного бандла (`.tmp/review-step6/mutant/`):
- `prefix-stop` (у `stop()` отобран chain, тело как в `acb9f1d`) → тест **зелёный**;
- `prefix-catch` (`started = false` **до** `await shutdownOnce()` — тот самый дефект, что назван в FREEZE §1.6) → тест **зелёный**;
- `prefix-full` (полный откат) → тест падает `no store survives the race`.
То есть у теста есть зубы только против полного отката; ни порядок в `catch`, ни chain в `stop()` он не пинует. Сценарий, который FREEZE §1.6 требовал («два конкурентных `start()` на пути отказа … второй `start()` получает ту же ошибку активации»), в файле отсутствует вовсе.
**Почему важно:** карточка ревью опирается на этот файл как на доказательство починки R-59; фактически половина правки не покрыта, а «мутационная проверка» не воспроизводится (см. §5). Остаётся и незакрытая половина R-59: `start()` во время незавершённого `start()` по-прежнему возвращает успех немедленно (`app.ts:1410`), хотя композиция может затем упасть.
**Минимальная правка:** перенести проверку `app.store === undefined` сразу после `Promise.allSettled([starting, stopping])` (до «операторского» `stop()`) — это ловит `prefix-stop`; и добавить сценарий падающего запуска (например, `dshHome`, указывающий на файл) с двумя одновременными `start()`, проверяя, что второй не сообщает об успехе.

### F4 — MINOR — отклонения от замороженного контракта не записаны (правило дельта-фриза)
`.tmp/runtime-composition/FREEZE-worker.md:7` («менять их можно только через дельта-фриз с записью в отчёте»); реализации: `attempt-launch.ts:165-197` (`worker` — резолвер, `attempts` → `store`, `teamAgents` → async `agents`), `AttemptLaunchRequest` (`operationId` вместо `expectedRevision`), `precheck` в поверхности (`:207`).
**Что не так:** сигнатуры/имена из §1.1–1.2 изменены, добавлен метод, пропущен тумблер — ни в `.work/plan-v0.3/evidence/runtime-composition-worker.md`, ни в самом FREEZE нет раздела с дельтой (FREEZE не менялся с 11:24).
**Почему важно:** фриз — линейка приёмки; без записанной дельты «контракт выполнен» недоказуемо. Отдельно отмечу: **две дельты обоснованы** — `AttemptRecord` (`packages/contracts/src/claim.ts:256-281`) действительно не несёт `revisions`, поэтому `frozen = attempt.revisions` из правила 7 был невыполним, и это прямо объяснено в модуле; резолверы вместо инстансов объяснены там же. Нарушена форма (запись), а не существо — кроме F3, где пропущен сам деливерабл.
**Минимальная правка:** добавить в отчёт слайса раздел «дельта-фриз» с этими четырьмя пунктами и основанием каждого.

### F5 — MINOR — `precheck` применяется ко всем решениям и убирает запись маршрутизации
`packages/controller/src/app.ts:1161-1169` (precheck вызывается для любого `admission`, и при `!verdict.ok` функция выходит **до** `routingAdmit.admit`); сравнить с `packages/controller/src/admission-routing.ts:474-494` (там гейт → `kind !== 'worker'` → …).
**Что не так:** два следствия. (1) `kind: 'review'` (и любое не-worker решение) тоже проходит pre-check: при необъявленном пресете решение отсекается до маршрутизатора, и запись `unrouted`/`REASON_REVIEW_PATH_NOT_COMPOSED` не появляется. (2) При отказе pre-check кольцо `admissionRouting.entries()`/`stats()` не получает записи вообще — журнал адмиссии решение записал, а поверхность маршрутизации считает, что ничего не было.
**Почему важно:** свойство критерия 2 (закрытый гейт — ни чтения, ни записи) **не нарушено** — проверено: при закрытом гейте precheck возвращает `{ok:true}` без чтений и записей, и `deferred` маршрутизации сохраняется (`tests/worker-production.test.mjs`, тест «a closed gate…»: `routing=deferred/admission-held`, `ports=0`, `attempts.entries()=[]`). Но наблюдаемость расходится: оператор видит отказ в одной поверхности и пустоту в другой.
**Минимальная правка:** вызывать pre-check только при `admission.kind === 'worker'`; при отказе — записывать решение в маршрутизацию (или внятно документировать, что pre-route отказ виден только в `attempts`).

### F6 — MINOR — запись `event` может называть переход, которого не было
`packages/controller/src/attempt-launch.ts:551-558` (`event = LAUNCH_EVENT_BY_OUTCOME[report.outcome]` для любого завершённого прогона) против `:553` (binding пишется только при `report.sessionId !== undefined`, и его отказ не отменяет `event`) и `packages/controller/src/scheduler-events.ts:119-131` (вердикт `agent.idle` опирается на то же условие).
**Что не так:** прогон `completed` без `sessionId` (или с неудавшимся `bind`) получает запись с `event: 'agent.idle'`, хотя переход «сессия смонтирована и ждёт» не произведён; инвентарь продюсеров утверждает `kind: 'producer'` на основании того же условного пути.
**Почему важно:** это ровно та «ложь в поверхность», против которой написан модуль; наблюдаемость §16.2 перестаёт быть однозначной.
**Минимальная правка:** писать `event` только когда переход действительно произведён (`sessionId` есть и `bind` вернул `ok`), либо в документации записи сказать, что `event` называет **соответствие исход→событие**, а не факт перехода.

### F7 — MINOR — якорь продюсера указывает на таблицу соответствий, а не на место перехода
`packages/controller/src/scheduler-events.ts:119-131` (`at: 'packages/controller/src/attempt-launch.ts:90'` и `:91`) — это строки литералов `completed: 'agent.idle'` / `failed: 'agent.failed'` (`attempt-launch.ts:88-93`).
**Что не так:** пин «в строке якоря есть литерал события в коде» выполняется таблицей соответствий, которая существует независимо от того, вызывает её кто-нибудь или нет; `lineHasLiteralInCode` кусается (проверено probe'ом: проза/строчный/блочный комментарий — `false`, код и строковый литерал — `true`), но отличить «таблицу» от «производителя перехода» он не может по построению.
**Почему важно:** вердикт `producer` честен ровно настолько, насколько честен `owner`: `agent.idle` подтверждён сквозным тестом (binding `idle`/`instance-lifecycle` виден в БД), `agent.failed` — нет (см. F8).
**Минимальная правка:** FREEZE §1.5 сам предписывает именно этот якорь, поэтому минимально — дописать в `owner`/отчёте, что якорь называется «строка соответствия», а не «строка вызова»; сильнее — якорить на `attempt-launch.ts:353` (binding `resource: 'idle'`) и `packages/execution/src/worker.ts:628` (`refuse`), тогда пин придётся расширить.

### F8 — MINOR — `agent.failed` не наблюдался ни одним тестом
`tests/worker-production.test.mjs` (единственный исход — `completed`), `tests/lib/attempt-fakes.mjs:140` (у фейка есть параметр `outcome`, но `failed`/`cancelled` не передаётся никогда).
**Что не так:** путь отказа (`attempt-launch.ts:535-548`, включая пере-чтение строки и запись `event` только при терминальном состоянии) не исполнялся ни в одном тесте слайса; второй вердикт `producer` держится только на лексическом якоре.
**Минимальная правка:** добавить в `worker-production.test.mjs` сценарий с `outcome: 'failed'`: попытка сеттлится `failed`, запись несёт `event: 'agent.failed'`, binding не пишется.

### F9 — MINOR — sink гейтов — библиотечный шов без продакшн-вызова
`packages/gate-runner/src/artifact-sink.ts:113` («the composition root injects as `AttemptGatePortOptions.artifacts`»), `packages/controller/src/app.ts:435` (`attemptGates?` — только опция) и `:1507` (передаётся в воркер, если задана).
**Что не так:** `createArtifactGateSink` и `createAttemptGatePort` вызываются только тестами; ни композиция приложения, ни строка Cordis гейт-порт и sink не собирают. Значит, `gate-result` как артефакт достижим только в развёртывании, которое само инжектит `attemptGates`, а не в этом слайсе. Отсутствие гейтов при этом не попадает в `attempts.missing` (там только `run`/`isolation`/`context`), то есть поверхность не говорит оператору «проверки не запускались».
**Почему важно:** критерий 4 закрыт тестом, но не продакшн-путём; это допустимо по фризу (гейты необязательны), однако формулировка в модуле обещает вызов из композиционного корня, которого нет.
**Минимальная правка:** либо собрать sink там, где есть artifact store, и передать как `attemptGates` (тогда шов перестаёт быть мёртвым), либо честно назвать в отчёте «гейты в этом шаге не монтируются» и поправить фразу в `artifact-sink.ts:113`.

### F10 — NIT — форматные повреждения от скриптовой правки
`packages/controller/src/app.ts:200` (две записи `Object.freeze({…})` слиты в одну строку), `:841` (`createAttemptLaunch({        worker: () => worker,` — двойной отступ), `:1181` (`)    },`).
**Почему важно:** гейта форматтера в `package.json` нет (`check` = typecheck + build + smoke + test + check:plan), так что это косметика; но такой диффом шумно ревьюить.
**Минимальная правка:** переформатировать три места.

### F11 — NIT — ключ аллокатора задан литералом
`packages/controller/src/app.ts:227-231` (`key: 'attempt-worktree'`), при том что REVIEW/TEAM_STATE/INSTANCE_BINDING экспортируют константу ключа (`review-schema.ts:43`, `team-state-schema.ts:43`, `instance-binding-schema.ts:53`).
**Вердикт по вопросу:** **допустимо, не дефект.** Ключ стабилен, совпадает с `journalName`, а адопция читает имя журнала; конвенция к тому же неоднородна (`REVIEW_CLAIM_ALLOCATION_KEY = 'review_claim'` ≠ `REVIEW_CLAIM_SCHEMA_NAME = 'review-claim'`). F-63b проверен: `tests/allocator-recovery.test.mjs` зелёный (R1) — потеря книги не перенумеровывает записанные миграции. Остаётся цена: та же строка живёт в двух местах.
**Минимальная правка:** `key: ATTEMPT_WORKTREE_SCHEMA_NAME` (константа теперь ре-экспортируется из барреля, `index.ts:293`) или новый `ATTEMPT_WORKTREE_ALLOCATION_KEY` в пакете-владельце.

---

## 4. Что проверено и сочтено корректным

**Критерий 1 (порядок, `runId`, повторный вход).**
- Порядок **измеряется**, а не выводится: фейки ведут журнал, а `worktrees.prepare`/`runtime.run` читают строку попытки из БД *внутри себя* (`tests/lib/attempt-fakes.mjs:169`, `:262`). Тест сравнивает точный список вызовов (`tests/worker-production.test.mjs:549-563`), а не подмножество, — ослабления нет.
- `claim` до `prepare`: `firstPrepare.attemptRow === 'leased'`; `settle` после `run`: внутри `run` строка ещё `leased`, после — `completed` (`:580-584`).
- `runId = attemptRunId(attemptId)` считается от контракта, а не от литерала (`:590-591`), и совпадает с фактическим запросом к порту.
- Последовательный повтор: `reused/ATTEMPT_TERMINAL`, ни одного вызова портов, строки БД и счётчики не двигаются (`:660-678`). Гонка — см. F1.
- Идентичность попытки детерминирована ключом операции (`schedulerClaimOperationId`), второй claim идемпотентен без дублей: `packages/execution/src/service.ts:871-893` возвращает записанный исход и **не** вызывает `record(...)` повторно (то есть новой outbox/evidence-записи нет).

**Критерий 2 (только при праве).**
- `launch` читает гейт первым и до любых чтений/записей; при закрытом — `deferred/ADMISSION_CLOSED`, счётчики резолверов нулевые (тест `tests/attempt-launch.test.mjs:118-142`), при нечитаемом гейте — `deferred/ADMISSION_UNREADABLE`.
- `precheck` при закрытом гейте не читает и не пишет (только `clock.now()`), запись не создаёт (`:175-179`), и `deferred` маршрутизации не подменяется: E2E held-gate показывает `deferred/admission-held`, `ports=0`, `attempts.entries()==[]`, `graph.transitions()==0`, пустые `claim_intent/attempt/attempt_worktree`/bindings.
- `passive` (не активирован) — ни вызовов портов, ни записей, все счётчики нулевые (`tests/worker-production.test.mjs:732-760`).
- Частичная композиция — поведение «как сегодня»: claim есть, попытка остаётся `leased`, `context.materialize`/`runtime.run` не вызываются, `missing=['context']` (`:762-811`).

**Критерий 3 (продюсеры).**
- Якоря честны по литералу: `attempt-launch.ts:90` = `completed: 'agent.idle',`, `:91` = `failed: 'agent.failed',` (проверено, в коде, не в комментарии).
- Пин обновлён осознанно и **кусается**: `lineHasLiteralInCode` отказывает прозе, строчному и блочному комментариям и принимает код/строковый литерал (probe). Лексический скан `.kick(` остался пустым, положительный контроль на `tests/scheduler.test.mjs` сохранён (`tests/scheduler-events.test.mjs`, 10/10).
- `agent.idle` действительно производится композицией: E2E видит строку binding `resource_state='idle'`, `resource_producer='instance-lifecycle'` для сессии прогона.
- Словарь: `LAUNCH_EVENT_BY_OUTCOME` заморожен и полон по `AttemptRunOutcomeKind`; `cancelled → agent.failed` соответствует §16.2.

**Критерий 4 (гейты, по чтению кода и теста).**
- `gate-result` пишется артефактом через реальный artifact store и реальный `createWorker`; `GATE_UNCONFIGURED` и `GATE_HEAD_MOVED` наблюдаемы как отказы с `details.gateRefusal`; `attempt_worktree`-схема нужна саге с изоляцией (`service.ts:369-376`) — отсюда и законность новой миграции. Sink не мёртв по смыслу (экспортирован, документирован, покрыт), но продакшн-вызова у него нет — F9. **Сам файл теста я не запускал** (бюджет; см. §6).

**Критерий 5 (ни одного модельного вызова).**
- `createAttemptRunPort` при построении только валидирует рантайм (`attempt-run.ts:194-206`), ни одного действия; `run` вызывает `owner.start` лишь при вызове.
- Ни один тест не доходит до живого платформенного рантайма: `DshSessionAdapter`/`mountDshRuntime` вне тестов; в тестах — только самодельные объекты `sessionController` (`tests/runtime.test.mjs:158`, `tests/session-conformance.test.mjs:157`) и фейковый `AgentRuntimePort` в `tests/attempt-run-port.test.mjs`. Тумблера нет — F3.

**R-59 (кроме F2).**
- Правка читается корректно: `started = false` перенесён **после** unwind в ветке отказа (`app.ts:1643-1648`), `stop()` и `start()` сериализованы через `lifecycleChain` (`:1412-1425`, `:1659-1672`), повторный `start()` после цикла поднимает свежую композицию, `stop()` идемпотентен.

**Правки Lead'а (дельты).**
- Миграция `attempt-worktree`: `ALLOCATED_MIGRATIONS` получает её **последней** (порядок = порядок выдачи номеров), ре-экспорт имени из барреля (`index.ts:293`), пины обновлены: `scripts/smoke.mjs` (`+6`, хвост имён), `tests/app-store.test.mjs` (6 ключей, `slice(-6)`, мощность множества версий 6), `tests/instance-migration.test.mjs` (deployed вычитает **две** миграции, `full.length - 2`, версия схемы после апгрейда сравнивается с последней миграцией `full`, добавлена проверка существования `attempt_worktree`).
- Проверено мной: `tests/instance-migration.test.mjs` 7/7 на ревизии после дельты; «не пересобранный журнал» — `after.migrations.slice(0, -2)` равна журналу deployed, то есть апгрейд **добавляет** строки; `tests/allocator-recovery.test.mjs` 4/4 и `tests/app-store.test.mjs` 3/3 (финальный прогон R2, 11/11 вместе с `worker-production`) — в `app-store` прямо проверяется адопция всех аллоцированных ключей из журнала контроллера после потери `registry.sqlite`.

**Границы и выдуманные значения.**
- `packages/contracts/**` не изменён, новых зависимостей нет, бандл контроллера — только `@deepseek-ai/cordis` + `node:*`.
- `frozenRevisionsOf` использует только реальные поля контракта (`Role.contractRevision` `team.ts:159`, `strategyRevision` `:163`, `AgentBlueprint.revision` `:198`; семейства `role`/`role-strategy`/`agent-blueprint` реальны в `revisions.ts:11-29,57`); отсутствие `workflow`/`config` названо в доккомментарии, а не выдумано.
- `buildAttemptInstructions` — только `title`/`description` (trim), worker добавляет идентичность сам (`buildAttemptPrompt`); E2E подтверждает промпт `Task 1\nDo the work`.
- `expectedRevision` в admission берётся из свежего `graph.get` (`attempt-launch.ts:517`), а не из выдуманного значения; `meta` — детерминированный ключ claim'а с корреляцией `attempt-launch`.

---

## 5. Невоспроизводимые утверждения

1. **«Мутационная проверка R-59»** (передана мне как факт отчёта Lead'а, `tests/start-race.test.mjs` как её носитель): воспроизвести **не удалось**. Три мутанта собранного бандла (`.tmp/review-step6/mutant/`) показывают: `prefix-stop` и `prefix-catch` тест не роняют, роняет только полный откат `prefix-full`. Команда: `node --test --test-isolation=none ".tmp/review-step6/mutant/start-race-<mutant>.test.mjs"`.
2. **«the row … builds the live port behind the deployment's own switch, default off (`index.ts`, `attemptRuntime`)»** (`app.ts:403`): невоспроизводимо — такого переключателя нет (см. F3). Команда: `Select-String -Path packages\*\src\*.ts -Pattern 'attemptRuntime'` → 1 совпадение, и это сам комментарий.
3. **FREEZE §1.2, правило 7** («`frozen = attempt.revisions`») в текущем контракте невыполнимо: `AttemptRecord` (`packages/contracts/src/claim.ts:256-281`) поля `revisions` не имеет; в коде честно взято `frozenRevisionsOf(identity)`, но дельта-фриза с этим основанием нет (F4).
4. **«19 путей»** в постановке: на момент ревью их стало **21** (дельта Lead'а 12:19–12:21). Команда: `git status --porcelain` (21 строка), mtimes `tests/instance-migration.test.mjs` 12:21:31, `tests/app-store.test.mjs` 12:19:54, `packages/controller/src/index.ts` 12:20:54.

---

## 6. Что осталось непроверенным и почему

- **`tests/gates-worker-composition.test.mjs`** (критерий 4) — прочитан выборочно, **не запускался**: бюджет задания ограничен тремя файлами, и Lead параллельно пересобирал дерево (lib-выходы пакетов в это время отсутствовали, прогон давал `missing build output`). Наблюдаемость `GATE_UNCONFIGURED`/`GATE_HEAD_MOVED` подтверждена по коду/ассертам, но не прогоном.
- **`tests/attempt-launch.test.mjs`, `tests/attempt-run-port.test.mjs`, `tests/attempt-context-port.test.mjs`** — прочитаны не полностью, не запускались (тот же бюджет).
- **`tests/app-store.test.mjs` и `tests/allocator-recovery.test.mjs`** — прогон **есть** (см. §2, 11/11, EXIT=0); они не запускались в момент, когда Lead держал `pnpm run build`, из-за `missing build output` — это среда, а не логика, и в находки не вынесено. Их вывод подтверждает дельту, но не отменяет того, что полный набор — гейт Lead'а.
- **Полный набор, `pnpm -r run build`, typecheck, `scripts/smoke.mjs`** — гейт Lead'а по заданию; я его не запускал.
- **Живой `AttemptRunPort` против настоящей DSH-сессии** — вне рамок (платный путь). Утверждение «второй `runAttempt` создаёт вторую сессию» выведено из кода (`dsh-session.ts:536-552` не отказывает повторному `runId`) и из отказа фейка, а не измерено на платформе.
- **`packages/controller/src/attempt-context.ts`** — проверены только швы/границы (не тянет модель, не выходит за зависимости контроллера); внутренняя честность снапшота — предмет собственного теста слота W-CTX, в этом ревью не разбиралась.
- **Гонки вне `launch`** (например, `stop()` во время `launch` в полёте, судьба trackWork при выключении гейта) — не проверялись: вне названных критериев.

---

## 7. Как воспроизводились замеры

Артефакты ревью (не в дереве, `.tmp` и так gitignored): `.tmp/review-step6/probe-dedup.mjs`, `probe-anchors.mjs`, `make-mutants.mjs`, `mutant/controller-prefix-*.js`, `mutant/start-race-prefix-*.test.mjs`. Дерево источников не изменялось; мутации применялись только к **копии** собранного бандла в `.tmp`.
