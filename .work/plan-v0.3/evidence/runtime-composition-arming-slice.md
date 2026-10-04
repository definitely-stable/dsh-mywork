# Шаг 3 · Вооружение планировщика (§16.1 / §16.2) — отчёт исполнения

- **Прогон:** **2/10 за сутки, 2 за этап** (`node scripts/run-counter.mjs record step-3-arming --note "шаг 3: вооружение планировщика (§16.1/§16.2)"` → exit 0; до записи было 1/10, единственная запись `task-9`; леджер `.analysis/loop/run-ledger.json`, зона `Asia/Yekaterinburg`, этап не объявлен).
- **База:** `main` HEAD `5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4` + незакоммиченные слайсы шагов 1–2. Чекаут
  платформы `C:\Reposit\deepseek-harness\deepseek-harness` (DSH `0.2.0-rc.2`). **Дата:** 2026-10-03.
- **Исполнитель:** Lead (`lead`, задача `task-1`, композиция) + Agent Team: `arming` (W1, `task-2`),
  `journal` (W2, `task-3`), `service` (W3, `task-4`), плюс `safety` (W4, `task-5`), `regression` (W5, `task-6`),
  `mount` (W6, `task-7`); независимый read-only ревьюер (R1, `task-8`).
- **Дизайн-основание:** `.work/plan-v0.3/evidence/runtime-composition-arming.md` (§10 — замороженные
  интерфейсы, §12 — 12 критериев приёмки).
- **Статус:** `READY_FOR_REVIEW` (режим execute). Независимое ревью получено: `PASS WITH FINDINGS` →
  дельта-проход `FIXES VERIFIED`. Приёмка принадлежит владельцу. Коммитов нет, push нет.
- **Замороженная ревизия (финальная, R3 = после правок по ревью и по дельта-проходу):** 15 файлов шага 3,
  SHA256 (16 hex) — `packages/controller/src/app.ts 6A10B6E781F9CD5C`, `index.ts 05CB8164D7A74CE5`,
  `scheduler-arming.ts 888F0289FBBD519C`, `admission-journal.ts 2ECCCF44464EFEEE`,
  `scheduler-events.ts 14B8E7E707FBB84F`, `packages/scheduler/src/service.ts 3FD55245B77F4C4E`,
  `packages/scheduler/src/index.ts 7AA2F468F943B30E`, `tests/scheduler-arming.test.mjs 442A141F6CB6063A`,
  `tests/admission-journal.test.mjs 7E379AF2911FA64E`, `tests/scheduler-events.test.mjs 5A2B0A75544D6FE0`,
  `tests/scheduler-safety-reconcile.test.mjs 58A567221CBD0A9E`, `tests/scheduler-state-projection.test.mjs A0A69D570FEBF090`,
  `tests/scheduler-arming-catalog.test.mjs 6B7250E246472679`, `tests/scheduler.test.mjs FE692DF91A96862F`,
  `scripts/smoke.mjs F439347B1E6F7871`.
  **Промежуточные ревизии названы честно:** R1 (до правок по ревью) отличалась четырьмя файлами
  (`scheduler-arming.ts 65B54B0E756E3E74`, `scheduler-events.ts CA83B4B812A9B493`,
  `tests/scheduler-arming-catalog.test.mjs 852D753826F08699`, `scripts/smoke.mjs` до R-58); R2 (после правок
  F1–F4) отличалась от R3 **только комментариями** в двух файлах (`tests/scheduler-arming-catalog.test.mjs`
  `45EA7460E8239CD3`, `scripts/smoke.mjs E1EB662B610D5525`) — правка по находкам дельта-прохода ДF1/ДF2.
  Хеши сняты до гейт-прогона и сверены после.

---

## 1. Проверка зависимости (что уже принято до этого шага)

| Условие | Доказательство |
|---|---|
| Шаг 2 принят как `READY_FOR_REVIEW` | `evidence/runtime-composition-instances-slice.md` §5 (гейты), §7 (10 критериев по одному) |
| Независимое ревью шага 2 получено и находки закрыты | `evidence/runtime-composition-instances-review.md` §1 `PASS WITH FINDINGS`, §8 `FIXES VERIFIED` |
| Источник `instances` собран в DSH-ряду, честно отсутствует без реестра | `app.ts:531-541` (вариант B до этого шага), `index.ts:342,352` |
| `InstanceBindingStore.reconcile` существует и не вызывается никем | `instance-binding.ts:282,460-470`; ограничение №2 отчёта шага 2 |
| Планировщик создаётся, но не вооружён | `app.ts` (до шага 3) — `createScheduler` без `start()` |
| Реестр §16: открытый долг — **только R-55** | `01-MASTER-PLAN.md` §16 (`:559-562`) |
| Бюджет кампании | §17; носитель `scripts/run-counter.mjs` |

Команды проверки зависимости (read-only):

| Команда | Exit | Наблюдение |
|---|---|---|
| `git rev-parse HEAD` | 0 | `5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4` — та же база, что у шага 2 |
| `git stash list` | 0 | пусто (слайсы шагов 1–2 не спрятаны) |
| `git status --short -- packages/contracts` | 0 | **0 строк** — контракты этим слайсом не тронуты |
| `git status --short -- packages/storage` | 0 | изменены три файла шага 1 (R-56), шаг 3 в них не писал |
| `node scripts/run-tests.mjs` (превью до правок) | — | не запускался как гейт зависимости; число шага 2 (1139/1139) взято из его отчёта и подтверждено итоговым 1192 = 1139 + 53 |

---

## 2. Пять решений владельца (один батч-вопрос 2026-10-03; все — рекомендованный вариант)

| № | Решение | Вариант | Реализовано |
|---|---|---|---|
| 1 | Условие вооружения и контейнмент | **A** — страж по `missingSources()` + предел подряд-отказов | `scheduler-arming.ts:226-233` (страж), `packages/scheduler/src/service.ts` `DEFAULT_SCHEDULER_FAILURE_LIMIT = 5` + самовыключение таймера; уточнение У1: отказ стартового тика вооружение **не** снимает |
| 2 | Место §16.2 safety reconcile | **A** — порт `safety` у `SchedulerDeps`, вызов на `startup`/`reconcile` | `SchedulerSafetyPort` в `packages/scheduler/src/service.ts`, `runSafety()`; форвардер `safetyForward` в `app.ts` |
| 3 | `config.changed` | **A** — записать «продюсера нет», refresh только на активации | `scheduler-events.ts` (`config.changed` = `kind:'none'`, `PRODUCER-UNREACHABLE`); refresh в `arm()` |
| 4 | Триггер R-55 | **A** — зафиксировать срабатывание, переезд отдельным слайсом | запись в реестр §16 мастер-плана этой правкой; `packages/contracts/**` шагом не менялся (`git status -- contracts` = 0 строк) |
| 5 | Триггер R-26 §4.2 | **A** — только запись «исполнителя по-прежнему нет» | запись в реестр §16; кода не добавляет |

Два уточнения варианта A внесены Lead'ом по ходу с обоснованием (дизайн §4.4): **У1** — стартовый тик есть
зонд, а не условие вооружения (иначе восстановимый случай «адаптер графа смонтировался позже» давал бы
постоянный отказ в вооружении); **У2** — `taskgraph`-адаптер не является монтируемым бандлом, и это
записывается как граница развёртывания.

---

## 3. Что сделано

### 3.1. §16.1 — старт, стоп, refresh (Lead, `task-1`)

- `packages/controller/src/app.ts`, блок `if (info.phase === 'active')`: после `publish()` создаётся
  `createSchedulerArming({ scheduler, state, catalog, bindings, liveness, clock, diagnostics })`, регистрируется
  диспоузер подсистемы `scheduler`, и вызывается `await armingRuntime.arm()`. `arm()` **никогда не бросает**,
  поэтому отказ вооружения не роняет монтирование строки.
- Порядок остановки не менялся: `settle` (`app.ts`) теперь зовёт `arming.disarm('stopped')`, а `up`-карта в
  `release` — идемпотентный второй вызов; планировщик, как и раньше, останавливается **первым** и **до** закрытия
  store'ов (`clearComposition()` обнуляет поверхность уже после `runtime.shutdown()`).
- `catalog.refresh()` входит в `arm()` и потому выполняется на каждой активации — это и есть «повторный refresh
  на событие конфигурации/каталога» для единственного существующего сигнала (перезапуск fiber при смене патча,
  решение владельца №3).
- `packages/controller/src/index.ts`: `mountModelCatalog(ctx, adapters)` перенесён **выше** `await app.start()`
  — иначе refresh в `arm()` наблюдает пустой реестр и навсегда помечает каталог пустым
  (`catalog-observation.ts:76-80`). Комментарий о том, почему refresh не делается на пути монтирования,
  переписан на актуальный.
- Стык планировщика и вооружения: планировщик принимает `safety` в конструкторе, модуль вооружения принимает
  планировщик, поэтому между ними стоит форвардер `safetyForward` (см. дизайн §10.2, примечание).

### 3.2. §16.2 — safety reconcile (W1 `task-2` + W3 `task-4`)

- `packages/scheduler/src/service.ts`: аддитивный `SchedulerDeps.safety?: SchedulerSafetyPort`,
  `SchedulerDeps.failureLimit?`, поля снимка `safetyRuns`/`safetyFailures`/`consecutiveFailures`/`lastSafetyError`.
  `safety.reconcile()` вызывается **до** `state.read()` на тиках `startup`/`reconcile` и **никогда** на
  `'event'`; отказ safety не роняет тик; предел подряд-отказов (по умолчанию 5) останавливает **таймер**, не
  сервис (ручные `kick()`/`reconcile()` продолжают работать, `start()` снова вооружает).
- `packages/controller/src/scheduler-arming.ts` (W1): страж по `missingSources()` → `catalog.refresh()` →
  `scheduler.start()`; `liveSessions() === undefined` ⇒ `InstanceBindingStore.reconcile` **не вызывается** и
  растёт `unknownLiveness`; стабильная идентичность записи
  `defineOperationMeta({ operationId: 'scheduler-safety-reconcile', correlationId: 'scheduler' })`
  (прецедент — `core/src/scheduler.ts:82`); отказ стора считается в `failures`, не бросается.

### 3.3. Инвентарь девяти событий и судьба решения (W2 `task-3`)

- `packages/controller/src/scheduler-events.ts`: `SCHEDULER_EVENT_PRODUCERS` — **тотально** по
  `SCHEDULER_EVENT_TYPES` (доказано компилятором: расширенный union даёт ровно одну ошибку TS2741), все девять
  вердиктов — `{kind:'none'}` с названной причиной и якорями: **7 `PRODUCER-UNREACHABLE` + 2 `NO-PRODUCER`**
  (`review.requested`, `workspace.enabled`). Ни одного выдуманного продюсера.
- `packages/controller/src/admission-journal.ts`: маршрутизация `admission` в §9-сагу **остаётся шагом 4**
  (решение владельца по вопросу 4 батча, зафиксировано в дизайне §7); неограниченный массив заменён кольцевым
  журналом (capacity 64, `stats().dropped`), поверхность `admissions` сохранила тип массива, добавлена
  `admissionJournal`. Докстрока прямо говорит: решение — предложение, следующий тик выводит его заново из
  состояния, поэтому `dropped` не означает «работа потеряна».

---

## 4. Изменённые и новые файлы

| Файл | Характер | Владелец |
|---|---|---|
| `packages/controller/src/app.ts` | композиция: вооружение в блоке активации, журнал, поверхность | Lead |
| `packages/controller/src/index.ts` | `mountModelCatalog` выше `app.start()`; экспорт нового публичного surface | Lead |
| `packages/controller/src/scheduler-arming.ts` | новый | W1 |
| `packages/controller/src/admission-journal.ts` | новый | W2 |
| `packages/controller/src/scheduler-events.ts` | новый | W2 |
| `packages/scheduler/src/service.ts`, `index.ts` | аддитивно: порт `safety`, предел подряд-отказов, снимок | W3 |
| `tests/scheduler-arming.test.mjs` | новый | W1 |
| `tests/admission-journal.test.mjs`, `tests/scheduler-events.test.mjs` | новые | W2 |
| `tests/scheduler.test.mjs` | дополнен | W3 |
| `tests/scheduler-safety-reconcile.test.mjs` | новый | W4 |
| `tests/scheduler-state-projection.test.mjs` | инверсия одной регрессии | W5 |
| `tests/scheduler-arming-catalog.test.mjs` | новый | W6 |

`packages/contracts/**` — **не менялся вовсе**; `packages/storage/**` — не менялся этим шагом (в дереве он
изменён слайсом шага 1, R-56); новой аллоцированной миграции нет ⇒ пины R-57 (`scripts/smoke.mjs` в части
миграций, `tests/app-store.test.mjs`) не правились. Живой профиль и леджер доски не трогались, коммитов и
`stash` нет.

Команды (read-only):
- `git rev-parse HEAD` → `5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4`; `git stash list` → пусто.
- `git status --short -- packages/contracts` → **0 строк**; `git diff --stat -- packages/storage` → 3 файла,
  +70/−9 (набор шага 1, не шага 3).
- `git status --short -- tests packages` — ровно перечисленные выше файлы плюс файлы слайсов шагов 1–2.

---

## 5. Гейты: команды и exit codes

| Команда | Exit | Наблюдение |
|---|---|---|
| `corepack pnpm -r run typecheck` | **0** | все пакеты, включая `controller` и `scheduler` |
| `corepack pnpm -r run build` | **0** | `packages/controller/lib/index.js` **705.54 kB** (было 684.32 kB в шаге 2); `packages/scheduler/lib/index.js` 124.33 kB, `lib/index.d.ts` 41.14 kB |
| `node node_modules/typescript/bin/tsc --noEmit -p packages/controller/tsconfig.json` | **0** | промежуточные прогоны до и после сборки |
| `node scripts/smoke.mjs` — **первый прогон** | **1** | `smoke: 1 step(s) failed`: «expected exactly three diagnostic lines, received 5» — гейт пинил число диагностических строк литералом и покраснел от двух законных новых строк. Находка **R-58**, исправлена структурно |
| `node scripts/smoke.mjs` — после правки | **0** | `smoke: all steps passed`; в шаге теперь проверяются семейства строк (mount/reconcile/stop ровно по одной, порядок, наличие отчёта арминга) вместо общего счёта |
| `node scripts/smoke.mjs` — мутация копии бандла (первая редакция правки) | **1** | отказ ровно на «the arming states its transitions on the same channel»; бандл восстановлен байт-в-байт. **Эта редакция оказалась вакуумной** (находка F1 независимого ревью): сообщение выдавала строка снятия из `up`-карты — см. §10 |
| `node scripts/smoke.mjs` — мутация **после** правки F1 | **1** | удаление `await armingRuntime.arm();` из копии бандла → отказ ровно на «the arming states its own outcome exactly once»; бандл восстановлен (`RESTORED_IDENTICAL=True`) |
| `node scripts/run-tests.mjs "tests/**/*.test.mjs"` — **первый прогон** | **1** | **Ложный красный, назван и объяснён:** параллельно с прогоном шла пересборка (`mtime` всех `packages/*/lib/index.js` = 19:28:30–19:31:33), и дочерний процесс `tests/claim-saga.test.mjs` импортировал `packages/execution/lib/index.js` в момент перезаписи → `ERR_MODULE_NOT_FOUND`. Причина — чужой `pnpm -r run build` в окне прогона (тот самый класс «превью-прогон во время чужой правки»); в шаге 3 дефекта нет. Перезапуск — на замороженной ревизии, без параллельных сборок |
| `node scripts/run-tests.mjs "tests/**/*.test.mjs"` — на ревизии R2 | **0** | `tests 1192 / suites 0 / pass 1192 / fail 0 / cancelled 0 / skipped 0 / todo 0`, `duration_ms 507649`; загрязнения не было (машина не мутировалась), но хвост прогона наложился на чужое окно, поэтому перезапущен |
| `node scripts/run-tests.mjs "tests/**/*.test.mjs"` — **на финальной ревизии R3** | **0** | `tests 1192 / pass 1192 / fail 0 / cancelled 0 / skipped 0 / todo 0`, `duration_ms 509239`; до шага было 1139/1139, то есть **+53 новых теста** ровно |
| `node scripts/check-plan-citations.mjs --dsh-checkout C:\Reposit\deepseek-harness\deepseek-harness` | **0** | `check-plan-citations: PASS (scope=full)` |
| `node scripts/smoke.mjs` — на финальной ревизии R3 | **0** | `smoke: all steps passed` (15 шагов) |
| точечные прогоны исполнителей | **0** каждый | `scheduler-arming` 11/11 · `admission-journal` 10/10 · `scheduler-events` 10/10 · `scheduler` 36/36 (29+7) · `scheduler-safety-reconcile` 8/8 · `scheduler-state-projection` 11/11 (10+1) · `scheduler-arming-catalog` 6/6 |
| `git rev-parse HEAD` · `git stash list` · `git status --short` | 0 | HEAD `5e67f532`, stash пуст, коммитов шага нет |

---

## 6. Критерии приёмки дизайна §12 — по одному

| № | Критерий | Доказательство |
|---|---|---|
| 1 | Активация вооружает | W5, «arming happens on activation and is lifted by the stop»: `armed === true`, `runtime.running === true`, `runtime.ticks ≥ 1`; W6 тест 2: **ровно один** `sleep` с задержкой 60 000 мс; W1: снимок `armed = committed && runtime.running` |
| 2 | Страж не пускает неполное наблюдение | W1 (страж-тест: `armed === false`, `ticks === 0`, `reason === 'incomplete-observation'`, `runtime.lastError === undefined`, `refresh` не вызван вовсе); W6 тест 5 (без `agents` — **ноль** sleep'ов на 60 000 мс); W5 `:399-403` (сообщение «the guard refuses an incomplete observation» при сохранённом `running === false`) |
| 3 | Порядок «refresh → первый тик» | W1: записанный порядок `['refresh','start','catalog-read','graph-ready','reviews-read']`; W6 тест 1: `listProviders ≥ 1` **во время** активации (mount) и `listModels === listProviders` |
| 4 | Каталог наблюдается, а не пуст | W6 тест 1 (`myworkAdapters.list('model-catalog') === ['dsh-llm']`) + W6 тест 4 (структурно: `indexOf('mountModelCatalog(ctx, adapters)') < indexOf('await app.start()')`, оба ≥ 0, каждое ровно один раз); мутация «поменять местами» → тесты 1 и 4 красные |
| 5 | Остановка снимает вооружение, порядок подсистем не изменён | W5: после `app.stop()` `armed === false`, `reason === 'stopped'`, `runtime.running === false`; `tests/app-subsystems.test.mjs` (существующий) по-прежнему ждёт `['evidence','lease','planner','execution','scheduler']`; W6 тест 2: после `dispose()` `pendingSleeps === 0` |
| 6 | Ни одного утёкшего таймера | W5-дельта: `RecordingClock.delays` = `[5000, 60000]` после старта, «sleepers on 60000» = 1, после `stop()` `pendingSleeps === 0`, и `advance(600 000)` новых задержек не добавляет; W6 тест 2 — то же на строчном уровне |
| 7 | Safety только на тиках безопасности | W4 (a): `passes` 1→2→3 и `safetyRuns` 1→2→3 на startup + 2 таймерных тика; **два событийных кика реально выполнили тик** (`ticks +1`, `plan.kick.source === 'event'`, `consecutiveFailures 0`) при неизменных `passes`/`safetyRuns`; W3 unit-тесты: safety не зовётся на `'event'` |
| 8 | «Неизвестно» ≠ «никто не жив» | W4 (b): слепой порт ⇒ `unknownLiveness` 1→2, `closed 0`, `failures 0`, `closed_at` мёртвой строки остаётся `NULL` — прочитано **сырым SELECT** по `runtime_binding` через `app.store.read(...)`, `openBindings()` строку всё ещё содержит; мутация «`undefined` ⇒ закрыть всё» → тест красный |
| 9 | Отказ сверки не роняет тик | W4 (e) — **модульный уровень, назван ограничением**: отказ как `Result{ok:false, SECURITY_DENIED}` и как исключение стора ⇒ `failures` 1→2, `lastError` липкий, `scheduler.snapshot().safetyFailures === 0` (исключение не вышло в тик), тики растут, план возвращается, стор спрошен с `meta.operationId === 'scheduler-safety-reconcile'`; W1: счётчик `failures` на двойнике стора |
| 10 | Предел подряд-отказов | W3 (7 новых тестов: `failureLimit: 2` ⇒ `running === false` и `lastError` заполнен, успешный тик сбрасывает счётчик, ручной `reconcile()` после самовыключения работает, `failureLimit: 0`/`safety: {}` ⇒ `TypeError`); W6 тест 3 (восстановление: 5 прокруток по 60 с при отсутствовавшем графе, таймер стоит) и тест 6 (контроль: без графа вовсе цикл выключается сам); W5 M2 |
| 11 | Инвентарь девяти событий | W2: ключи `deepEqual` `SCHEDULER_EVENT_TYPES` (эталон непуст, 9 уникальных), `produced ∪ unproduced` = девять ровно один раз в порядке §16.2, девять различных `why`, у всех девяти — непустые существующие `file:line`, метки 7 `PRODUCER-UNREACHABLE` + 2 `NO-PRODUCER`; лексический скан 183 файлов: **0** событийных `.kick(` при положительном контроле 11 попаданий; тотальность — компилятором (расширенный union ⇒ ровно одна TS2741); мутация «выдуманный продюсер» → красный |
| 12 | Журнал ограничен | W2: 200 решений при `capacity 64` ⇒ `retained === 64`, `dropped === 136`, хвост `T-137…T-200` в порядке, массив/записи/`stats()` заморожены, время из инжектированных часов; `capacity` 0/-1/1.5/NaN/Infinity/2^53 ⇒ `TypeError`; мутация «кольцо → неограниченный массив» → красный |

**Уточнение к критериям 1/2/6, внесённое по ходу (находка W6, замерена):** `clock.pendingSleeps` сама по себе
**вакуумна** как признак вооружения — на тех же инъецированных часах спит heartbeat контроллера
(`leaseMs/3` = 5 000 мс), поэтому строка без вооружённого планировщика тоже имеет один запланированный `sleep`.
Все проверки вооружения переведены на **задержку** (`RecordingClock`, ровно один `sleep` на
`DEFAULT_SCHEDULER_POLICY.reconcileIntervalMs`); вакуумность старой формы измерена контрольной мутацией W5
(M3: невооружённый бандл + `pendingSleeps >= 1` ⇒ **зелёный**, + проверка задержки ⇒ **красный**). Дизайн §12
исправлен той же правкой.

**Что в критериях осталось частичным (названо, не спрятано):** критерий 9 доказан на модульном уровне —
сквозного шва «сверка отказала» на уровне приложения нет (authority стора зафиксирована на `mywork-db`, корень
резолвит собственный стор); критерий 4 доказан поведенчески (тест 1) и структурно (тест 4), потому что
относительный порядок `mount`/`start` поведенчески неразличим как таковой; в критериях 3/4 содержимое
`CatalogSnapshot` на строчном уровне не наблюдаемо (наружу публикуются только `myworkController` и
`myworkAdapters`), поэтому «первый тик решил по непустому каталогу» следует из «refresh прочитал
зарегистрированный адаптер во время активации» + флага `ready`.

---

## 7. Мутационные проверки (все — на копиях в `.tmp/`, репозиторные артефакты не мутировались)

| Гвард / инвариант | Мутация | Кто, где | Наблюдение |
|---|---|---|---|
| Страж не пускает неполное наблюдение | `state.missingSources()` → `[]` | W1, `.tmp/arming-smoke/mutant.mjs` | все ключевые утверждения страж-теста переворачиваются (`refresh` вызван, `start` вызван, `armed === true`) |
| Предел подряд-отказов | убрать предел / инкремент счётчика / пропустить event-guard | W3, копия `packages/scheduler/lib/index.js` в `.tmp/mut/` | 4 / 3 / 1 красных соответственно, контрольная рука 36/36 |
| Safety вызывается на верном пути | убрать вызов сверки | W4, `.tmp/mutation/run.mjs` (копия бандла) | M1 — 5 красных |
| «Неизвестно» ⇒ не закрывать | `undefined` ⇒ закрыть всё | W4 | M2 — (b) красный |
| Порядок «сверка → чтение» | чтение раньше сверки | W4 | M3 — тест порядка красный |
| Отказ сверки поглощён | M4a проглочен / M4b исключение выпущено в тик / M4c отказ `Result` выпущен | W4 | все три — (e) красный (первый черновик M4 был инертным и заменён — названо) |
| Ветка «store не собран» | убрать `skipped` | W4 | M5 — (d) красный |
| Событийный кик не сверяет | M6: сверять и на `'event'` | W4 | (a) красный |
| Кольцевой буфер | неограниченный массив | W2, `.tmp/w2-scan/mutations/` | критерий 12 красный (`entries=200 ≠ 64`) |
| Честность инвентаря | `review.rejected` → `kind:'producer'` | W2 | критерий 11 красный («does not contain the literal review.rejected») |
| Тотальность инвентаря | расширенный union (`+ 'workspace.disabled'`) | W2, пробник `.tmp/w2-scan/totality/` | ровно одна ошибка TS2741 на `Record<Widened, …>` |
| Вооружение наступает | `await armingRuntime.arm()` → no-op в копии бандла | W5, `.tmp/w5-mutation/` | M1 — красный на несущем `armed`; M2 — красный ровно на задержке 60 000 мс; **M3 (контроль вакуумности)** — прежняя проверка `pendingSleeps >= 1` на невооружённом бандле **зелёная** |
| Порядок `mount`/`start` | поменять местами в копии `index.ts` и бандла | W6, `.tmp/w6-mut/` | тест 1 красный (поведенчески) + структурный предикат теста 4 красный |
| Анти-У1 (отказ стартового тика снимает вооружение) | копия бандла | W6, `.tmp/w6-mut2/` | тесты 2, 3, 6 красные — ровно набор «вооружение/восстановление/выключение» |
| Структура `smoke.mjs` (первая редакция, R-58) | подменить текст линий арминга в **копии бандла**, затем восстановить | Lead | `node scripts/smoke.mjs` → **exit 1**, отказ ровно на «the arming states its transitions on the same channel»; бандл восстановлен байт-в-байт (`RESTORED_IDENTICAL=True`), повторный smoke → exit 0. **Мутация не различала редакции: ревью (F1) показало, что та же зеленота сохраняется при полностью удалённом `arm()`** — правка переделана |
| Структура `smoke.mjs` (после F1) | удалить `await armingRuntime.arm();` в копии бандла | Lead | `node scripts/smoke.mjs` → **exit 1**, отказ ровно на «the arming states its own outcome exactly once»; восстановление подтверждено хешем |
| Контроль предела (после F2) | `const DEFAULT_SCHEDULER_FAILURE_LIMIT = 5` → `= 2` **в копии `packages/controller/lib/index.js`** | Lead | `tests/scheduler-arming-catalog.test.mjs` → **exit 1, 5/6**, красный ровно на новом равенстве. **Уточнение ДF2:** мутировать надо именно контроллер-бандл — эффективный дефолт вшит туда (`controller/lib/index.js`), тогда как копия `packages/scheduler/lib/index.js` даёт 6/6; связь «один дефолт — два места» названа в §8 |

Правило соблюдено: мутации шли на копиях; единственное исключение — проверка `smoke.mjs`, где копия бандла
подменяла репозиторный файл на время прогона, после чего восстановление подтверждено хешем.

---

## 8. Ограничения и что осталось непроверенным (честно)

1. **Живой профиль не монтировался** (запрет владельца). «В DSH-ряду `missingSources() === []`» — записанное
   ранее допущение, не замер: если реестр `agents` резолвится позже применения строки контроллера, живое
   развёртывание останется в варианте B и **не вооружится**. Это безопасное поведение (цикла ошибок нет), но
   его нельзя выдавать за вооружение.
2. **`taskgraph`-адаптер не является монтируемым бандлом** (дизайн §4.4-У2): в развёртывании без его строки
   вооружённый планировщик дойдёт до предела подряд-отказов и выключит таймер. Это граница развёртывания, а не
   дефект вооружения; она названа и в дизайне, и здесь.
3. **Наблюдаемость с хоста ограничена:** объект приложения — локальная константа `apply`; с хоста видны только
   `myworkController.info()` и `myworkAdapters`. Состояние вооружения доступно тестам и эффект-замыканию плюс
   одна строка диагностики при `diagnostics: true`. Расширение `ControllerInfo` — правка `packages/contracts/**`,
   в этот шаг не входила.
4. **Критерий 9 (отказ сверки не роняет тик) доказан на модульном уровне** — сквозного шва «сверка отказала» на
   уровне приложения нет (authority стора зафиксирована на `mywork-db`).
5. **Адмиссия не подключалась** (`hold`, `resumeAdmission`, маршрутизация в §9-сагу) — это шаг 4, как и
   требовалось. Решения по-прежнему не исполняются: журнал наблюдаем, но не маршрутизирован.
6. **Ни у одного из девяти событий нет продюсера** (§6 дизайна): 7 `PRODUCER-UNREACHABLE` + 2 `NO-PRODUCER`.
   Вооружённый планировщик в этом развёртывании — timer-only; событийный путь покрыт только unit-тестами
   сервиса, сквозным путём он не проверен.
7. **R-59 (найден при дизайн-проходе, не исправлен):** `started = false` выставляется до `await shutdownOnce()`
   (`app.ts`, блок `catch`), поэтому конкурентный второй `start()` может собирать новое состояние, пока
   `clearComposition()` дочищает старое. Живого пути к гонке в репозитории нет (строка применяется один раз,
   cordis ждёт диспоузер перед перезапуском), но дефект записан, а не забыт.
8. **Наблюдение при чтении кода:** после самовыключения таймера по пределу (`retire()`) `abort` становится
   `undefined`, поэтому `Scheduler.stop()` выходит немедленно и **не** ждёт `this.chain` — то есть ручной
   `reconcile()`, запущенный в это окно, остановкой не дожидается. Окно узкое (таймер уже мёртв), поведение
   названо, чтобы не выглядело гарантией.
9. **Двойники вместо реального стора:** `tests/scheduler-arming.test.mjs` использует структурный двойник
   `InstanceBindingStore` (предмет — дисциплина порта, не SQL); настоящее закрытие строк проверяет
   `tests/scheduler-safety-reconcile.test.mjs` на реальной БД.
10. **Сканер инвентаря лексический:** он видит литеральные `event: '…'` внутри вызова `.kick(`; динамически
    собранное имя события — вне его возможностей (задокументировано в тесте).
11. **Один дефолт — два места (находка дельта-прохода ДF2):** эффективный `DEFAULT_SCHEDULER_FAILURE_LIMIT`
    для строки вшит в `packages/controller/lib/index.js` (контроллер-бандл инлайнит пакет `scheduler`;
    runtime-импортов `@dsh-mywork/*` в нём 0), поэтому мутация того же текста в
    `packages/scheduler/lib/index.js` не меняет поведение строки. Связь названа в комментарии теста
    (`tests/scheduler-arming-catalog.test.mjs`) и здесь; снимать её через явный `failureLimit` в fixture не
    стали — это добавило бы в шаг API, которого никто не просит.

---

## 9. Процесс

- **Один writer на файл, карта заморожена до спавна** (дизайн §11): Lead — `app.ts`/`index.ts`; W1 `arming` —
  `scheduler-arming.ts` + его тест; W2 `journal` — журнал, инвентарь и два их теста; W3 `service` — пакет
  `scheduler` и `tests/scheduler.test.mjs`; W4 `safety`, W5 `regression`, W6 `mount` — по одному тест-файлу
  каждый. Ни один тест-файл не переиспользовался двумя исполнителями; пересечений write-scope не возникло.
- **Задачи на доске команды:** `task-1`…`task-7` (все `completed`), `task-8` — независимое ревью. Каждая
  содержала file-scope, спецификацию и приёмку.
- **Сборки координировал Lead** (единственный писатель `packages/controller/lib`): модуль W3 собирал свой пакет
  сам; общеpiesочная сборка запускалась Lead'ом после того, как все три модуля появились на диске.
- **Правки по чужим находкам:** W2 нашёл, что в моей проводке `admissionJournal.admit(…)` вызывался как метод,
  хотя по §10.3 это порт — исправлено (`journalAdmit.admit(...)`); W6 нашёл вакуумность `pendingSleeps` —
  уточнение внесено в дизайн §12 и в тест W5; первая редакция смоук-гейта покраснела — исправлена структурно
  (R-58).
- **Границы соблюдены:** `packages/contracts/**` не менялся; `packages/storage/**` не менялся этим шагом; новой
  аллоцированной миграции нет; живой профиль `C:\Users\Dmitry\.dsh` и леджер доски не трогались; коммитов и
  push нет; scratch — в `.tmp/` (gitignored), рекурсивных удалений по вычисленному пути не выполнялось.
- **Бюджет:** прогон 2/10 за сутки, 2 за этап; пять стоп-условий §17 проверены перед прогоном (ни одно не
  сработало).
- **Скауты дизайн-прохода** (4 read-only субагента) дали карту шва, инвентарь продюсеров, разбор контейнмента и
  факты по гейтам; их находки перепроверены Lead'ом по исходнику перед записью в дизайн.

---

## 10. Независимое ревью и правки по находкам

**Ревьюер** — отдельный агент `reviewer` (не автор ни одного проверяемого файла), режим **review**, read-only;
файл — `.work/plan-v0.3/evidence/runtime-composition-arming-review.md`.

**Первый проход — `PASS WITH FINDINGS`.** Все 12 критериев §12 подтверждены по исходнику; 14/14 хешей
заморозки совпали дважды (до и после мутаций); гейты зелёные; границы процесса соблюдены. Мутаций — 11, все
на копиях, после каждой бандл восстановлен по хешу.

| Находка | Severity | Что было не так | Правка Lead'а | Доказательство правки |
|---|---|---|---|---|
| **F1** | **MAJOR** | `scripts/smoke.mjs`: `countOf('scheduler') >= 1` выполнялось **одной строкой `disarm()`** из `up`-карты, поэтому smoke оставался зелёным при полностью удалённом `arm()` (измерено ревьюером: `smoke: all steps passed`, exit 0) | Раздельные проверки: ровно одна строка `scheduler (not armed\|armed) ` и ровно одна `scheduler disarmed ` | Мутация «удалить `arm()` из копии бандла» → **smoke exit 1** ровно на «the arming states its own outcome exactly once»; бандл восстановлен байт-в-байт |
| **F2** | MINOR | `tests/scheduler-arming-catalog.test.mjs`: контроль выхода по пределу использовал потолок `<= FAILURE_LIMIT`, поэтому при `DEFAULT_SCHEDULER_FAILURE_LIMIT = 2` файл проходил 6/6 | Равенства: `sleepsWhenRetired === FAILURE_LIMIT - 1` и `retiredAt + 2 === FAILURE_LIMIT` (стартовый тик — первый в серии, У1) | Мутация `DEFAULT_SCHEDULER_FAILURE_LIMIT = 2` в копии бандла → **exit 1, 5/6** (прежде 6/6) |
| **F3** | MINOR | `scheduler-events.ts:6`: анкер `packages/scheduler/src/service.ts:392-407` смещён на ~120 строк | Анкер заменён на `service.ts:511-527` (отказ `requireKick` на `:520`) | Тип/сборка 0; анкер сверен по файлу |
| **NIT** | NIT | `scheduler-arming.ts:227-232`: ветка стража не сбрасывала `lastRefreshError` прошлой попытки (из композиции недостижимо, но контракт снимка читается иначе) | В ветку добавлен `lastRefreshError = undefined` с пояснением | `tsc` 0, `tests/scheduler-arming.test.mjs` 11/11 |
| **F4** | MINOR | Отчёт исполнения на момент чтения был скелетом с `<!-- FILL -->` | Дописан этой же ревизией | — |

**Инцидент во время ревью (назван, не спрятан):** параллельная пересборка (`corepack pnpm -r run build`,
запущенная ревьюером 19:30:50–19:31:35) совпала с полным прогоном тестов Lead'а и дала **ложный красный**:
дочерний процесс `tests/claim-saga.test.mjs` импортировал `packages/execution/lib/index.js` в момент
перезаписи → `ERR_MODULE_NOT_FOUND`. Содержимое артефактов пересборка не изменила
(`controller/lib/index.js` = `B4CB7BA19B3C2AE6` до и после), поэтому числа ревьюера сверяемы с заморозкой;
прогон перезапущен на замороженной ревизии после запрета на любые сборки во время гейта.

**Дельта-проход — `FIXES VERIFIED`** (секция «ДЕЛЬТА-ПРОХОД» в том же файле ревью, вердикт первого прохода не
переписывался). Подтверждено экспериментом (на изолированном стенде, живое дерево не менялось):

| Правка | Статус | Доказательство дельта-прохода |
|---|---|---|
| F1 (smoke) | подтверждена | удаление `arm()` в копии бандла → smoke **exit 1**, отказ ровно на «the arming states its own outcome exactly once» |
| F2 (контроль предела) | корректна, с уточнением ДF2 | обе новые проверки краснеют при `failureLimit = 2`, старая потолочная — **зелёная** (то есть она и правда не ловила понижение); уточнение: мутировать надо контроллер-бандл |
| F3 (анкер) | закрыта | `requireKick` на `service.ts:512`, проверка события на `:520`; `scheduler-events` 10/10 |
| NIT (`lastRefreshError`) | закрыт | порядок присваиваний согласован с веткой успеха; `scheduler-arming` 11/11 |

**Новые находки дельта-прохода — обе закрыты этой же ревизией:**

- **ДF1 (MINOR):** отчёт цитировал результат мутации F1 старой фразой, которой в `smoke.mjs` уже нет; та же
  фраза оставалась в комментарии `scripts/smoke.mjs:226`. → Цитаты в §5/§7 исправлены на фактические
  сообщения; комментарий переформулирован (`scripts/smoke.mjs`, хеш R3 `F439347B1E6F7871`).
- **ДF2 (MINOR):** «зубы» контроля F2 измеримы только на **контроллер**-бандле — эффективный дефолт вшит туда
  (`packages/controller/lib/index.js`, runtime-импортов `@dsh-mywork/*` там 0), мутация того же текста в
  `packages/scheduler/lib/index.js` даёт 6/6. → Названо в комментарии теста, в §8 п.11 и в §7.

**Инцидент во время дельта-прохода (самораскрытие ревьюера, назван честно):** в изолированном стенде пакет
`scheduler` остался junction'ом на живое дерево, поэтому мутация `DEFAULT_SCHEDULER_FAILURE_LIMIT = 2` ушла в
**живой** `packages/scheduler/lib/index.js` на ≈85 секунд (19:56:45–19:58:10). Восстановление подтверждено
хешем (`74899D639BB44703`, 124 335 B) и независимым свидетелем (`tests/scheduler.test.mjs` 36/36, включая
«the default failure limit is five consecutive failed ticks»); junction заменён реальной копией, рецидив
исключён. Влияние на гейт: предыдущий полный прогон (1192/1192) шёл в те же минуты, поэтому он **перезапущен**
на финальной ревизии, и ниже приведено число незагрязнённого прогона.

**Итог:** `PASS WITH FINDINGS` (первый проход) → все находки закрыты → `FIXES VERIFIED` (дельта-проход).
Приёмка принадлежит владельцу; отчёт носит статус `READY_FOR_REVIEW`.
