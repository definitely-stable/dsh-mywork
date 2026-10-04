# Шаг 3 · Вооружение планировщика (§16.1 / §16.2) — дизайн-проход (read-only)

- **Прогон:** 2/10 за сутки, 2 за этап (`node scripts/run-counter.mjs record step-3-arming`, exit 0, леджер
  `.analysis/loop/run-ledger.json`; до записи — 1/10, единственная запись `task-9`).
- **База:** `main` HEAD `5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4` + незакоммиченные слайсы шагов 1–2 (45 путей,
  `git stash list` — пуст). Чекаут платформы `C:\Reposit\deepseek-harness\deepseek-harness` (DSH `0.2.0-rc.2`).
- **Дата:** 2026-10-03, 18:26–19:0x +05:00 (`Asia/Yekaterinburg`).
- **Режим:** execute, **дизайн-проход** — только чтение; ни один файл кода не изменён.
- **Скауты (read-only, отдельные агенты):** S1 — продюсеры девяти событий; S2 — шов жизненного цикла и сигналы
  строки; S3 — контейнмент фоновых отказов и потребители диагностики; S4 — гейты, счётчик прогонов, пины
  миграций. Их находки сведены ниже с якорями; каждое утверждение перепроверено Lead'ом по исходнику.
- **Решения владельца:** получены **одним батч-вопросом 2026-10-03**, все пять — рекомендованный вариант
  (см. §16: A/A/A/A/A). Реализация следует им; два уточнения варианта A внесены ниже явно (§4.4).

---

## 1. Вердикт дизайн-прохода

**ШОВ НАЙДЕН, ОБЪЁМ ОГРАНИЧЕН, ШЕСТЬ WRITER-СЛОТОВ.** Вооружение встраивается в уже существующую точку
активации (`app.ts:914-923`) и уже существующий порядок остановки (`settle` + `up`-карта), поэтому
«start/stop в том же порядке» — не новая механика, а две строки в существующем блоке. Регрессия шага 2, которую
шаг 3 обязан инвертировать, — **ровно одна** (`tests/scheduler-state-projection.test.mjs:442`): остальные
утверждения «планировщик не вооружён» (`tests/app-subsystems.test.mjs:81-82`,
`tests/scheduler-state-projection.test.mjs:398`) остаются верными, потому что относятся к развёртываниям
**без** порта живости — там вооружение запрещено условием §4.

Три вещи, которые дизайн обязан назвать честно и которые меняют форму шага:

1. **`catalog.refresh()` на текущем пути монтирования наблюдает ПУСТОЙ реестр.** `mountModelCatalog(ctx, adapters)`
   стоит в `packages/controller/src/index.ts:370` — **после** `await app.start()` (`:366`), а
   `createCatalogObservation` резолвит реестр в момент refresh (`catalog-observation.ts:82-85`). Refresh внутри
   `start()` без переноса монтирования даёт `ready = true` с `EMPTY_CATALOG_SNAPSHOT` (`:76-80`) — то есть
   вооружённый планировщик навсегда решал бы по пустому каталогу, а «нет маршрута» выглядело бы как «нет работы».
   Это не мелочь: §16.1 требует refresh **до** `start()` именно ради этого.
2. **`missingSources()` не выставлен на поверхность приложения** (S3: единственный потребитель — собственный
   `read()` проекции, `scheduler-state.ts:119`; на хосте недостижим). Страж вооружения не может читать эту
   диагностику, не расширив `MyWorkApplication`; но модуль вооружения создаётся **внутри** `app.ts` и получает
   объект проекции напрямую — расширять контракт `MyWorkApplication` не нужно.
3. **У вооружённого тика нет свидетеля, а у таймера — предохранителя.** `reconcileLoop`
   (`packages/scheduler/src/service.ts:298-315`) пустой `catch` («safety path не останавливается на первой
   ошибке»), в пакете нет ни логирования, ни счётчика подряд-отказов; `snapshot()` недостижим с хоста
   (S3 §3). Вооружение без политики отказа = тихий вечный цикл ошибок — ровно то, что запрещено заданием.

---

## 2. Проверка зависимости (что принято до шага 3)

| Условие | Доказательство |
|---|---|
| Шаг 2 закрыт, статус `READY_FOR_REVIEW` | `.work/plan-v0.3/evidence/runtime-composition-instances-slice.md` — 10 критериев §5 по одному, гейты §5: typecheck 0, build 0, smoke 0, **1139/1139**, цитаты `PASS (scope=full)` |
| Независимое ревью шага 2 получено | `.../runtime-composition-instances-review.md` §1 `PASS WITH FINDINGS` (0 BLOCKER / 0 MAJOR / 2 MINOR / 1 NIT), §8 `FIXES VERIFIED`; N1/N2 внесены после дельта-прохода и его вердиктом не покрыты — названо в отчёте |
| Источник `instances` собран в DSH-ряду, отсутствует в развёртывании без реестра | `app.ts:531-541` (вариант B), `index.ts:342,352` |
| `InstanceBindingStore.reconcile({liveSessions, meta})` есть и никем не вызывается | `instance-binding.ts:233-239,282,460-470`; ограничение №2 отчёта шага 2 |
| `liveSessions()` может вернуть `undefined` (реестр без `list()`) | `agent-liveness.ts:47-51`; регрессия `tests/scheduler-state-projection.test.mjs:475-479` |
| Планировщик создаётся, но не вооружается | `app.ts:915` — `createScheduler` без `start()`; регрессия `tests/scheduler-state-projection.test.mjs:442` |
| Реестр §16: открытый долг — **только R-55** (R-56/R-57 закрыты) | `01-MASTER-PLAN.md` §16 (`:559-562`) |
| Бюджет этапа/суток | §17, носитель `scripts/run-counter.mjs`; на 2026-10-03 18:26 — `прогон 1/10 за сутки, 1 за этап` |

**Зависимость принята.** Ни один пункт шага 3 не блокирован.

---

## 3. Карта шва (что уже есть, куда встаёт вооружение)

### 3.1. Точка активации — `packages/controller/src/app.ts`

```
913          const info = await runtime.activate()
914          if (info.phase === 'active') {
915            scheduler = createScheduler({ state, admit, clock })
916            up.set('planner', subsystem('planner', () => undefined))
917            up.set('execution', subsystem('execution', () => undefined))
920            const schedulerRuntime = scheduler
921            up.set('scheduler', subsystem('scheduler', () => schedulerRuntime.stop()))
922            publish()
923          }
```

- **Вставка — после `:922`, внутри `try`.** Свойства: (i) store'ы и источники собраны — `runtime.activate()`
  проходит `acquire → openStores → reconcile → admissionHold → phase='active'` (`lease/src/lifecycle.ts:214-250`),
  а проекция построена над ленивыми источниками ещё при композиции (`app.ts:528-557`); (ii) refresh каталога —
  строкой выше `start()`; (iii) один раз за активацию — `start()` защищён флагом `started` (`:772`),
  `activate()` — флагом `activated` (`runtime-root.ts:397-399`); (iv) отказ попадает в `catch` `:924`, который
  уже вызывает `shutdownOnce()`.
- **Пассивный контроллер вообще не собирает планировщик** (`:914`), поэтому «не вооружать, когда не лидируем» —
  уже существующий факт, а не новое условие.

### 3.2. Точка остановки — уже правильная, менять порядок не нужно

- `settle: async () => { await scheduler?.stop() }` (`app.ts:892-894`) — шаг **settle** из
  `['admission','settle','release']` (`deployment.ts:171`), то есть планировщик останавливается **первым** и
  **до** закрытия store'ов; `stop()` идемпотентен (`service.ts:254-256`), поэтому повторный вызов из
  `release` (`up`-карта в обратном порядке, `app.ts:897-902`) — no-op.
- `clearComposition()` (`:642-660`) обнуляет `scheduler` уже **после** `runtime.shutdown()`
  (`unwind()` `:669-686`), поэтому окна «вооружённый таймер над закрытыми store'ами» на штатном пути нет.

### 3.3. Что меняется в существующих файлах

| Файл | Изменение | Кто |
|---|---|---|
| `packages/controller/src/app.ts` | обёртка вооружения в блоке `:914-923`, `settle` → `disarm`, журнал решений вместо массива, поверхность `schedulerArming`/`admissionJournal` | Lead |
| `packages/controller/src/index.ts` | перенос `mountModelCatalog(ctx, adapters)` **выше** `await app.start()` (см. §1.1, §8) | Lead |
| `packages/scheduler/src/service.ts` | опциональный порт `safety` (аддитивно) + предел подряд-отказов безопасности | W3 |
| `packages/scheduler/src/index.ts` | экспорт нового типа порта | W3 |
| `tests/scheduler-state-projection.test.mjs` | инверсия **одного** утверждения `:442` (приложение с портом живости теперь вооружено); `:398` и остальные — без изменений | W5 |
| `tests/scheduler.test.mjs` | unit-тесты сервиса: порядок «safety → чтение состояния», отказ safety не роняет тик, предел подряд-отказов | W3 |
| `scripts/smoke.mjs`, `tests/app-store.test.mjs` | **не меняются**: шаг не аллоцирует миграцию (R-57 не задет — 5 аллокаций остаются пятью) | — |

---

## 4. Вооружение: условие, политика, контейнмент

### 4.1. Что происходит сегодня с развёртыванием без платформенного реестра (факты S3)

`agentLiveness === undefined` → источник `instances` не собран (`app.ts:531-541,551`) → `missingSources()`
= `['instances']` → `read()` бросает `state-unavailable` **на каждом** тике (`scheduler-state.ts:118-126`).
`SchedulerService.start()` вооружает таймер **до** результата стартового тика (`service.ts:245-248` — оба
обработчика ведут в `reconcileLoop`), а `reconcileLoop` глотает отказ (`:307-313`) и продолжает спать-и-тикать
вечно. Ни счётчика подряд-отказов, ни логирования, ни breaker'а в репозитории нет (S3 §5: переиспользуемых
retry/backoff/breaker-утилит **не существует**; ближайшие формы — «стоп + `lost`/`reason`»
`heartbeat.ts:139-152` и «дедлайн → типизированный отказ» `storage/src/atomic.ts:152-158`).

### 4.2. Варианты условия и политики

| | Вариант | Последствие |
|---|---|---|
| **A (рекомендуется)** | **Страж до вооружения + предел подряд-отказов после.** Не вооружаем, если `missingSources() ≠ []`; вооружаем только после успешного `catalog.refresh()` и успешного стартового тика; после вооружения таймер останавливается сам после `failureLimit` подряд неудачных тиков, причина и `lastError` записаны | Развёртывание без реестра не вооружается вовсе (нет цикла ошибок); постоянный отказ после вооружения (битая декларация, пропавший `taskgraph`-адаптер) прекращает цикл и называет причину |
| **B** | Только страж, без предела: после вооружения отказы копятся в `lastError`/счётчиках, таймер идёт вечно | Соответствует нынешней доктрине сервиса («safety path не останавливается на первой ошибке»), но оставляет тихий вечный цикл — ровно то, что запрещено заданием |
| **C** | Вооружать всегда, без стража | Отвергается: развёртывание без реестра получает вечный цикл `state-unavailable` раз в 60 с и ни одного полезного тика |

### 4.3. Почему страж опирается на `missingSources()`, а не на догадку

`missingSources()` — единственная существующая диагностика полноты наблюдения (`scheduler-state.ts:109-113`),
и её отказ типизирован (`state-unavailable` с `details.missingSources`). Страж создаётся **внутри** `app.ts`,
поэтому получает объект проекции напрямую; расширять `MyWorkApplication` не требуется. Прецедент
«условной активации по факту поверхности» уже есть: `app.scheduler === undefined` у пассивного контроллера
(`app.ts:914`) и `startupTrace`/`admitting` (`:392-396`).

**Чего страж не ловит:** отсутствующий `taskgraph`-адаптер (`app.ts:479-497` бросает `ADAPTER_UNAVAILABLE`) —
backend-строка может смонтироваться **позже** этого корня (`:472-477`), поэтому гейт по реестру был бы ложью;
именно этот случай закрывает предел подряд-отказов из варианта A.

### 4.4. Два уточнения варианта A, внесённые по ходу (обоснование явное)

**У1. Стартовый тик — зонд, а не условие вооружения.** Формулировка варианта A («вооружаем только после
успешного стартового тика») оказалась бы **постоянным отказом в вооружении для восстановимого случая**:
`taskgraph`-адаптер резолвится лениво и может смонтироваться позже этого корня (`app.ts:472-497`), а триггера
повторного вооружения в этом шаге нет вовсе (нет продюсеров §6, нет подписки §8). Поэтому: отказ стартового
тика **не снимает** вооружение, а считается первым из подряд-отказов; таймер продолжает тикать, и ровно
`failureLimit` (по умолчанию 5) ограничивает серию. Так восстановимая (адаптер появился через тик) и
постоянная (адаптера нет вовсе) причины различаются поведением, а не догадкой. **Цена названа:** при
постоянной причине развёртывание получает до 5 неудачных тиков (≈5 минут при интервале по умолчанию), после
чего таймер останавливается сам, а причина видна в `runtime.lastError`/`consecutiveFailures`. Развёртывание
**без** порта живости по-прежнему не вооружается вовсе (§4.3) — цикла ошибок там нет.

**У2. Факт развёртывания, который обязан быть записан.** `packages/beads-adapter` — единственная реализация
`TaskGraphPort` (`beads-adapter/src/adapter.ts:112`) — **не является монтируемым бандлом**: в её манифесте нет
секции `dsh`/`bundle` и нет `cordis.patch.yml`, а её плагин-грань (`beads-adapter/src/plugin.ts:28`) не
включена ни в один бандл репозитория и не пинится ни одной строкой профиля. Следствие: развёртывание, в
котором строка `taskgraph` не смонтирована, вооружится (если порт живости есть) и остановится по У1. Это не
дефект вооружения, а честная граница развёртывания: она записывается в отчёт и в ограничения, а не
маскируется.

---

## 5. §16.2 safety reconcile: место, порядок, «неизвестно», отказ

**Место.** Единственный писатель, закрывающий мёртвые строки, — `InstanceBindingStore.reconcile`
(`instance-binding.ts:282,460-470`). Он вызывается **до** чтения состояния на тиках безопасности
(`source: 'startup' | 'reconcile'`), но **не** на событийных киках: событийный тик реагирует на известное
изменение, а сверка мёртвых сессий — это компенсация **недоставленного** события, то есть буквально §16.2.

**Порядок внутри тика:** `safety.reconcile()` → `state.read()` → решение. Именно в этом порядке, потому что
проекция читает `runtime_binding`: закрытие мёртвой строки делает наблюдение этого же тика правдивым.

**`liveSessions() === undefined`.** Сверка **не вызывается вовсе**, ни одна строка не закрывается, и это
считается отдельным счётчиком `unknownLiveness` — «неизвестно» ≠ «никто не жив»
(`agent-liveness.ts:47-51`, ограничение №2 шага 2). Различие `[]` (известный ноль) и `undefined` (неизвестно)
сохраняется как в шаге 2.

**Отказ.** Отказ сверки (нет store'а, отказ `SECURITY_DENIED`, закрытая БД) **не роняет тик**: он считается в
`safetyFailures` и попадает в `lastSafetyError`; тик продолжает решать. Ошибка сверки не должна превращаться в
ошибку решения.

**OperationMeta.** Стабильная идентичность по прецеденту тика (`core/src/scheduler.ts:82` `TICK_META`):
`defineOperationMeta({ operationId: 'scheduler-safety-reconcile', correlationId: 'scheduler' })`
(`core/src/guards.ts:44`). Стабильный id, а не растущий, — сверка идемпотентна, идентичность нужна только
гейту записи.

---

## 6. Девять событий §16.2 — инвентарь продюсеров (честная запись, без выдуманных)

Источник списка — `packages/contracts/src/scheduler.ts:119-150` (закрытый список; неизвестный кик —
`TypeError`, `service.ts:392-407`). Терминология скаута S1 и Lead'а согласована: **`PRODUCER-UNREACHABLE`** —
путь, выполняющий переход, в коде существует, но **ни одного вызова в продакшне** нет; **`NO-PRODUCER`** —
не существует и самого пути. Проверено по исходнику (grep/read, не по тестам):

| # | Событие | Путь, который выполнял бы переход (file:line) | Вызовов в продакшне | Вердикт |
|---|---|---|---|---|
| 1 | `task.created` | создание задачи — только `graph.mutatePlan({create})`: `packages/planner/src/service.ts:576` → `beads-adapter/src/adapter.ts:910`; `TaskGraphPort.createTask` не существует | нет: `Planner.stage/submit/apply` зовутся только из `tests/plan-mutation.test.mjs`, строка плагина (`controller/src/index.ts:332-379`) планировщика не касается | **PRODUCER-UNREACHABLE** |
| 2 | `task.ready` | готовность выводится бэкендом, а не пишется MyWork: `beads-adapter/src/mapping.ts:130` (`open → ready`); записи — через `graph.transition` (`adapter.ts:584`), и ни один вызывающий не целит в `ready` | нет | **PRODUCER-UNREACHABLE** |
| 3 | `dependency.closed` | зависимость закрывается, когда блокер доходит до `done`/`closed`: `execution/src/integrator.ts:1104` (`transition(…, 'done', …)`, помощник `:632`) | нет: `createIntegrator` зовётся только из `tests/integrator-*.test.mjs` | **PRODUCER-UNREACHABLE** |
| 4 | `review.requested` | чистая машина перехода есть: `core/src/task.ts:378` (`executing → awaiting-review`) | нет: у `transitionTask` **ноль** вызовов в `packages/**`; `ReviewQueue.requestReview` (`review-queue.ts:1642`) перехода **не** делает — он отказывает, пока задача не `awaiting-review` (`:1675`), а `→ awaiting-review` не пишет никто | **NO-PRODUCER** |
| 5 | `review.rejected` | `ReviewQueue.rejectReview` (`execution/src/review-queue.ts:2093`) | нет: очередь собрана (`app.ts:827`), но метод зовут только тесты | **PRODUCER-UNREACHABLE** |
| 6 | `agent.idle` | `InstanceBindingStore.transition({resource:'idle', producer:'instance-lifecycle'})` (`controller/src/instance-binding.ts:413`); граница, которая звала бы, — `Worker.settle` → `saga.settle` (`execution/src/worker.ts:583`, `createWorker` `:494`) | нет: `bind/transition/close/reconcile` встречаются только в `tests/instance-*.test.mjs`, `createWorker` — только в `tests/worker-*.test.mjs` | **PRODUCER-UNREACHABLE** |
| 7 | `agent.failed` | `Worker.refuse` → `settle({outcome:'failed'})` → `saga.settle({to:'failed'})` (`execution/src/worker.ts:628-637`, saga `execution/src/service.ts:960`) | нет: тот же `createWorker` | **PRODUCER-UNREACHABLE** |
| 8 | `config.changed` | единственный в репозитории мутатор состояния, которое читает тик, — `CatalogObservation.refresh()` (`controller/src/catalog-observation.ts:134`, потребление `scheduler-state.ts:131`) | нет: `refresh()` зовут только тесты (`tests/scheduler-state-projection.test.mjs:437,470`), а `index.ts:377-378` прямо говорит, что путь монтирования не refresh'ит | **PRODUCER-UNREACHABLE** |
| 9 | `workspace.enabled` | **нет никакого**: `TeamStateStore` — только чтение (`team-state.ts:124-129`), поле `enabled` читается (`:562`), но не пишется никем; модуль сам объявляет «This slice composes the read; it does not compose the writer» (`:69-71`), строки вставляют только тесты | нет — **и не может быть** | **NO-PRODUCER** |

**Платформенные события, которые в продакшне реально эмитятся** (проверено S1 в чекауте DSH) и к которым
**ни одна** строка MyWork не подписана: `agent/status` (`core/agent-loop/src/agent.ts:150`), `agent/error`
(`:248`), `session/disposed` (`core/session/src/index.ts:1174`), `hmr/reload` (`boot/hmr/src/index.ts:578`),
`settings/document-updated` (`settings/settings/src/index.ts:317,337`), `app-boot/config-reload`
(`boot/app-boot/src/index.ts:300`), `plugin-manager/changed` (`boot/plugin-manager/src/index.ts:788`). В
репозитории MyWork нет ни одного `ctx.on(`/`ctx.emit(`. Эти якоря — карта для **будущих** продюсеров, а не
основание объявить их существующими.

**Ещё один существующий, но никем не вычерпанный носитель недоставленных событий:** durable-outbox с готовым
читателем (`storage/src/outbox.ts:100`, `storage/src/store.ts:192`), который наполняется (`planner/src/service.ts:429`
и др.), но не вычерпывается ничем, кроме тестов. Это законная будущая поверхность восстановления пропущенных
событий; в этом шаге она **не** подключается (иначе тик получил бы вторую, не объявленную в §16.2 логику).

**Следствие, которое обязано быть записано, а не подразумеваться:** в этом развёртывании вооружённый
планировщик — **timer-only**; событийный путь сервиса существует, но недостижим из продакшна, и единственная
работающая причина тика — safety-путь §16.2 (плюс стартовый reconcile §16.1). Ценность вооружения сейчас —
именно safety-путь: сверка `runtime_binding` закрывает мёртвые строки, а стартовый reconcile читает мир один
раз до первых решений.

**Носитель записи.** Модуль-инвентарь с полным покрытием типа:
`SCHEDULER_EVENT_PRODUCERS: Readonly<Record<SchedulerEventType, SchedulerEventProducer>>`, где вердикт —
`{kind:'producer', owner, at}` либо `{kind:'none', why}`. Полнота по построению: добавление десятого события в
контракт ломает сборку. Гейт-тест девятикратно проверяет **не только** полноту, но и честность: для
`kind:'producer'` названный файл существует и содержит литерал события; для `kind:'none'` — поиск вызовов
`scheduler.kick(`/`.kick({` по `packages/**` вне самого инвентаря и контрактов даёт **пустое** множество
(проверяется на непустом наборе искомых литералов — девять имён событий).

---

## 7. Что делает тик с решением (admission): маршрутизация — шаг 4, массив — не оставлять

**Решение: маршрутизация `admission` в §9-сагу в этот шаг НЕ входит** и остаётся шагом 4 вместе с адмиссией
(`hold`, `resumeAdmission`, которые запрещены заданием). Обоснование: маршрутизация требует `OperationMeta` и
владельца claim-пути — это ровно карточка адмиссии; шаг 3 не должен строить половину саги.

**Но молчаливый неограниченный массив как «решение» не остаётся.** Сегодня: `const admissions: unknown[] = []`
(`app.ts:470`), `admit` пушит в него (`:567-574`), поверхность `admissions` отдаёт копию (`:767-769`); запись
о неограниченном росте уже есть (`evidence/foundation-30-subsystems.md:40`). Замена:

- `createAdmissionJournal({ clock, capacity })` — **кольцевой буфер** последних `capacity` решений
  (по умолчанию 64) + счётчики `{admitted, retained, dropped, capacity}`;
- тип поверхности `admissions: readonly unknown[]` **сохраняется** (пять существующих тестов читают только
  `.length === 0`), меняется семантика: это последние `capacity` решений, а не все;
- новая поверхность `admissionJournal` — единственное место, где видны счётчики (в том числе `dropped`).

**Почему это не потеря решений.** Тик детерминированно выводит решения из состояния и никогда не читает
полезную нагрузку события (`service.ts:5-11`): решение — предложение, а не обязательство, и следующий тик
выведет его заново, пока состояние не изменилось. Журнал — наблюдаемость, не очередь; это записывается
в докстроке модуля и в отчёте, чтобы «dropped» не читалось как «работа потеряна».

---

## 8. Повторный refresh на «конфигурация/каталог изменились»

| Что существует | Что делаем |
|---|---|
| Смена строки/патча → перезапуск fiber (`vendor/loader/src/config/entry.ts:103-105`) → предыдущее приложение **останавливается** (cordis `_unload` ждёт все disposer'ы) → строка применяется заново → новая активация | Refresh входит в `arm()` и потому выполняется **на каждой активации**: это и есть «refresh на событие конфигурации» для единственного существующего сигнала |
| Смена набора адаптеров/каталога: наблюдатель реестра есть (`registry.ts:112-124`), но не подключён; у наблюдения каталога подписки нет вовсе (`catalog-observation.ts:42-49`) | Решение владельца №3 (§16). Рекомендация — **не подключать в этом шаге**: подписка без продюсера была бы спекулятивной обвязкой, а её отсутствие уже названо в инвентаре §6 честной записью |

**Обязательный перенос монтирования.** `mountModelCatalog(ctx, adapters)` переезжает в `index.ts` выше
`await app.start()`: иначе refresh в `arm()` наблюдает пустой реестр и помечает наблюдение готовым
(`catalog-observation.ts:76-80`), то есть вооружённый планировщик решает по пустому каталогу. Цена названа
честно: `app.start()` (и, значит, завершение монтирования строки) теперь **ждёт** чтения провайдеров;
внутренняя доступность контроллера от этого не зависит — сервисы публикуются конструктором
(`index.ts:407,459`), а refresh стоит в самом конце активации, после подсистем и store'ов. Ошибка провайдера
не пробрасывается: `performRefresh` превращает её в `outages` (`catalog-observation.ts:110-120`).

---

## 9. Сработавшие триггеры реестра §16

| Триггер | Статус | Что это значит для шага 3 |
|---|---|---|
| **R-55** — «появление пакета-владельца либо **вооружение планировщика** — что раньше» (`01-MASTER-PLAN.md:559`) | **Сработал этим шагом** | Переезд durable-схемы Team/Workspace/Agent в пакет-владельца + строка домена в `AUTHORITY_MATRIX` + правка пина `tests/authority.test.mjs` — это правка `packages/contracts/**` (запрещена без отдельного решения) и новый пакет. Решение владельца №4 |
| **R-26 §4.2** — фазовые потолки `maxConcurrentLlm`/`maxHeavyTools`, триггер «слайс «источник `instances` + наблюдение ресурсов»» (`:520`) | **Сработал шагом 2** | Исполнителя потолков по-прежнему нет: его точка — рантайм, стартующий вызов модели или тяжёлый инструмент (`core/src/scheduler.ts:613-616`), а таким рантаймом ни планировщик (он не зовёт LLM), ни шаг 3 не являются. Решение владельца №5 — только запись |

---

## 10. Замороженные интерфейсы (исполнители обязаны следовать буквально)

### 10.1. `packages/scheduler/src/service.ts` (аддитивно, W3)

```ts
/** Компенсирующая сверка safety-пути (§16.2); зовётся до чтения состояния тика. */
export interface SchedulerSafetyPort {
  reconcile(): void | Promise<void>
}

export interface SchedulerDeps {
  readonly state: SchedulerStatePort
  readonly admit: SchedulerAdmitPort
  readonly clock: ClockPort
  /** НОВОЕ: сверка безопасности; отсутствует — тик идёт как раньше. */
  readonly safety?: SchedulerSafetyPort
  /** НОВОЕ: предел подряд-отказов таймера; отсутствует — предел по умолчанию. */
  readonly failureLimit?: number
  readonly policy?: Partial<SchedulerPolicy>
  readonly limits?: Partial<SchedulerLimits>
}

export interface SchedulerSnapshot {
  readonly running: boolean
  readonly ticks: number
  readonly admissions: number
  readonly queued: number
  /** НОВОЕ: сколько раз safety-порт был вызван / отказал. */
  readonly safetyRuns: number
  readonly safetyFailures: number
  /** НОВОЕ: подряд неудачных тиков таймера. */
  readonly consecutiveFailures: number
  readonly lastPlan?: SchedulerPlan
  readonly lastError?: string
  readonly lastSafetyError?: string
}
```

Семантика (обязательна к тестам): `safety.reconcile()` вызывается **до** `state.read()` при
`kick.source === 'startup' | 'reconcile'`, никогда при `'event'`; отказ safety не роняет тик (`safetyFailures`,
`lastSafetyError`); `failureLimit` (по умолчанию 5, значение < 1 — `TypeError`) останавливает **собственный
цикл** таймера после стольких подряд неудачных тиков, оставляя `running === false` и `lastError`; успешный тик
сбрасывает счётчик. **Стартовый тик — первый в серии** (уточнение У1, §4.4): его отказ считается обычным
подряд-отказом, `start()` по-прежнему возвращает вызывающему свой результат (как и раньше, `service.ts:249`),
но цикл остаётся вооружённым и сам остановится на пределе.

### 10.2. `packages/controller/src/scheduler-arming.ts` (новый, W1)

```ts
export type SchedulerDisarmReason = 'incomplete-observation' | 'stopped'

export interface SchedulerSafetySnapshot {
  readonly passes: number
  readonly closed: number          // сколько строк закрыто сверкой
  readonly unknownLiveness: number // liveSessions() === undefined
  readonly skipped: number         // store/порт не собран
  readonly failures: number
  readonly lastError?: string
}

export interface SchedulerArmingSnapshot {
  readonly armed: boolean                    // собственный флаг И scheduler.snapshot().running
  readonly reason?: SchedulerDisarmReason
  readonly detail?: string                   // почему именно так, человекочитаемо
  readonly missingSources: readonly SchedulerStateSourceName[]
  readonly lastRefreshError?: string         // отказ catalog.refresh() (У1: вооружение не отменяет)
  readonly runtime: SchedulerSnapshot        // зеркало снимка сервиса, без пересчёта
  readonly safety: SchedulerSafetySnapshot
}

export interface SchedulerArmingDeps {
  readonly scheduler: Scheduler
  readonly state: SchedulerStateProjection
  readonly catalog: CatalogObservation
  readonly bindings: () => InstanceBindingStore | undefined
  readonly liveness: () => AgentLivenessPort | undefined
  readonly clock: ClockPort
  readonly diagnostics?: boolean
}

export interface SchedulerArming {
  readonly safety: SchedulerSafetyPort
  arm(): Promise<SchedulerArmingSnapshot>
  disarm(reason: SchedulerDisarmReason, detail?: string): Promise<void>
  snapshot(): SchedulerArmingSnapshot
}

export function createSchedulerArming(deps: SchedulerArmingDeps): SchedulerArming
```

**Стык в композиции (внесено Lead'ом при реализации, интерфейс выше не меняется).** Планировщик принимает
`safety` в конструкторе, а модуль вооружения принимает планировщик — поэтому в `app.ts` между ними стоит
тонкий форвардер `safetyForward: SchedulerSafetyPort = { reconcile: async () => { await arming?.safety.reconcile() } }`,
который резолвит вооружение на каждом тике безопасности. Ни один из объектов не держит другой в момент
конструирования, а тик, пришедший до `arm()` (сегодня такого нет), не делает ничего вместо отказа.

`arm()`: (1) уже вооружён → снимок; (2) `state.missingSources()` непуст → запись
`'incomplete-observation'` + `detail`, сервис **не** стартует; (3) `catalog.refresh()` — отказ **записывается**
в `detail`, но вооружение продолжается (У1); (4) `scheduler.start()` — отказ **записывается** (он же первый
подряд-отказ), цикл остаётся вооружённым; (5) успех → `armed`. **`arm()` никогда не бросает** — иначе
вооружение роняло бы монтирование строки. `disarm()` идемпотентен и зовётся из `settle`/`up`-карты при
остановке (`reason: 'stopped'`). Диагностика (при `diagnostics: true`) — одна строка на **переход**
состояния, не на такт.

### 10.3. `packages/controller/src/admission-journal.ts` (новый, W2) и `scheduler-events.ts` (новый, W2)

```ts
export const ADMISSION_JOURNAL_CAPACITY = 64
export interface AdmissionJournalEntry { readonly at: EpochMs; readonly kick: SchedulerKick; readonly admission: SchedulerAdmission }
export interface AdmissionJournalStats { readonly admitted: number; readonly retained: number; readonly dropped: number; readonly capacity: number }
export interface AdmissionJournal { readonly admit: SchedulerAdmitPort; entries(): readonly AdmissionJournalEntry[]; stats(): AdmissionJournalStats }
export function createAdmissionJournal(options: { clock: ClockPort; capacity?: number }): AdmissionJournal

export type SchedulerEventProducer =
  | { readonly kind: 'producer'; readonly owner: string; readonly at: string }
  | { readonly kind: 'none'; readonly why: string }
export const SCHEDULER_EVENT_PRODUCERS: Readonly<Record<SchedulerEventType, SchedulerEventProducer>>
export function producedSchedulerEvents(): readonly SchedulerEventType[]
export function unproducedSchedulerEvents(): readonly SchedulerEventType[]
```

---

## 11. Карта владения файлами (заморожена до спавна) и тест-файлы

Один writer на файл; ни один тест-файл не переиспользуется двумя исполнителями.

| Слот | Файлы (единственный писатель) | Работа |
|---|---|---|
| **Lead** | `packages/controller/src/app.ts`, `packages/controller/src/index.ts` | композиция: обёртка вооружения, журнал, поверхность, перенос `mountModelCatalog` |
| **W1 `arming`** | `packages/controller/src/scheduler-arming.ts`, `tests/scheduler-arming.test.mjs` | модуль вооружения + его тесты (страж, порядок refresh→start, контейнмент, идемпотентность, disarm на остановке) |
| **W2 `journal`** | `packages/controller/src/admission-journal.ts`, `packages/controller/src/scheduler-events.ts`, `tests/admission-journal.test.mjs`, `tests/scheduler-events.test.mjs` | журнал решений + инвентарь девяти событий + их тесты |
| **W3 `service`** | `packages/scheduler/src/service.ts`, `packages/scheduler/src/index.ts`, `tests/scheduler.test.mjs` | порт `safety`, порядок вызова, предел подряд-отказов, снимок; unit-тесты сервиса |
| **W4 `safety`** | `tests/scheduler-safety-reconcile.test.mjs` | сквозные тесты §16.2: сверка на тиках безопасности, `undefined` ⇒ ничего не закрыто, закрытая строка исчезает из следующего наблюдения, отказ сверки не роняет тик |
| **W5 `regression`** | `tests/scheduler-state-projection.test.mjs` | инверсия утверждения `:442` + тест «вооружённое приложение с портом живости» |
| **W6 `mount`** | `tests/scheduler-arming-catalog.test.mjs` | строчный (row-level) тест через cordis `Context` (прецедент — `tests/routing.test.mjs:409-448`): монтирование строки с фейковыми `llm` и `agents`, порядок «каталог до первого тика», провайдеры каталога видны в первом тике, вооружение наблюдается по запланированному `sleep` инъецированных часов |
| **Reviewer** | `.tmp/step3-review/**` (scratch, read-only по дереву) | независимое ревью по исходнику + дельта-проход |

`packages/contracts/**` — **не меняется** (ни одного файла). `packages/storage/**` — не меняется. Новой
аллоцированной миграции нет ⇒ `scripts/smoke.mjs` и `tests/app-store.test.mjs` (пины R-57) не правятся.

---

## 12. Критерии приёмки шага 3 (проверяются по одному, по исходнику)

1. **Активация:** при полном наблюдении (порт живости передан) `app.start()` оставляет
   `app.schedulerArming.snapshot().armed === true`, `runtime.running === true`, `runtime.ticks ≥ 1` и
   запланированный `sleep` **ровно с задержкой `DEFAULT_SCHEDULER_POLICY.reconcileIntervalMs`** (60 000 мс).
2. **Страж:** без порта живости (`missingSources() = ['instances']`) приложение **не вооружено**:
   `armed === false`, `runtime.running === false`, `runtime.ticks === 0`, `reason === 'incomplete-observation'`,
   `runtime.lastError === undefined` и **ни одного** `sleep` с задержкой `reconcileIntervalMs` — цикла фоновых
   ошибок нет.
   **Уточнение по ходу (находка W6, замерена):** `pendingSleeps` сама по себе **вакуумна** как признак
   вооружения — на тех же инъецированных часах спит heartbeat контроллера (`leaseMs/3` = 5 000 мс при
   `leaseMs` по умолчанию 15 000), поэтому строка без вооружённого планировщика тоже имеет один
   запланированный `sleep`. Все проверки вооружения обязаны опираться на **задержку**, а не на факт наличия
   сна (`RecordingClock extends FakeClock`, записывающий аргумент `sleep`).
3. **Порядок §16.1:** `catalog.refresh()` завершается **до** первого тика — доказывается порядком
   наблюдённых операций (чтение каталога раньше чтения графа) на фикстуре с адаптером каталога.
4. **Каталог не пуст:** `mountModelCatalog` смонтирован **до** `app.start()` — приложение с
   model-catalog-адаптером наблюдает его провайдеров уже в первом тике (регрессия на переезд из §8).
5. **Остановка:** `app.stop()` (и отказ старта) оставляют `running === false`, счётчик тиков не растёт,
   порядок подсистем неизменен (`['evidence','lease','planner','execution','scheduler']`, диспоуз в обратном).
6. **Ни одного утёкшего таймера:** после остановки инъецированные часы не имеют запланированных `sleep`
   (в том числе `sleep` с задержкой `reconcileIntervalMs`; см. уточнение к критерию 2 — heartbeat спит на тех
   же часах и снимается вместе с активацией, поэтому `pendingSleeps === 0` проверяется именно после полной
   остановки); повторный `arm()`/`disarm()` идемпотентны.
7. **Safety на верном пути:** сверка вызывается ровно один раз на тик безопасности **до** чтения состояния и
   **никогда** на событийном кике (счётчики вызовов на шпионе).
8. **«Неизвестно» ≠ «никто не жив»:** `liveSessions() === undefined` ⇒ `InstanceBindingStore.reconcile`
   не вызван, ни одна строка не закрыта, `safety.unknownLiveness` вырос; при списке — мёртвые строки закрыты,
   и **следующий** тик их больше не наблюдает (проверка по БД, не по моку).
9. **Отказ сверки не роняет тик:** закрытый store / отказ прав ⇒ тик возвращает план, растёт
   `safety.failures`, `lastSafetyError` заполнен.
10. **Предел подряд-отказов:** при недоступном состоянии (например, нет `taskgraph`-адаптера) таймер
    останавливается сам, `consecutiveFailures ≥ failureLimit`, `running === false`, `lastError` заполнен;
    успешный тик сбрасывает счётчик; отказ **стартового** тика не снимает вооружение (У1, §4.4).
11. **Инвентарь девяти событий:** ключи `SCHEDULER_EVENT_PRODUCERS` совпадают с `SCHEDULER_EVENT_TYPES`
    (сравнение множеств и длин на непустом эталоне), каждый вердикт назван; для `kind:'none'` лексический поиск
    не находит ни одного продюсера, для `kind:'producer'` названный файл существует и содержит литерал события.
12. **Журнал решений ограничен:** после `N > capacity` решений `entries().length === capacity`,
    `stats().dropped === N - capacity`, поверхность `admissions` сохраняет тип массива и не растёт безгранично.

---

## 13. Мутационные проверки (по одной на гвард/инвариант)

| Мутация | Ожидание |
|---|---|
| Снять условие стража (вооружать при `missingSources() ≠ []`) | красный критерий 2 (появляется `startup-tick-failed` + цикл) |
| Убрать `catalog.refresh()` из `arm()` | красный критерий 3/4 (тик падает `state-unavailable`, `ticks === 0`) |
| Вернуть `mountModelCatalog` под `app.start()` | красный критерий 4 (первый тик видит пустой каталог) |
| Убрать `safety.reconcile()` из пути безопасности | красный критерий 7/8 |
| Сделать сверку «`undefined` ⇒ закрыть всё» | красный критерий 8 |
| Снять предел подряд-отказов | красный критерий 10 |
| Заменить кольцевой буфер на неограниченный массив | красный критерий 12 |
| Дописать выдуманного продюсера в инвентарь | красный критерий 11 (нет литерала события в названном файле) |
| Вернуть `running === false` в `:442` | красный критерий 1 |
| Убрать `up.set('scheduler', …)`/`settle` | красный критерий 5/6 |

Правило: мутация на **копии** в `.tmp/`, репозиторный файл не трогается; после мутации — восстановление и
пересборка.

---

## 14. Гейты, бюджет, окружение

- Гейты (bare `pnpm` сломан, R-06): `corepack pnpm -r run typecheck`, `corepack pnpm -r run build`,
  `node scripts/smoke.mjs`, `node scripts/run-tests.mjs "tests/**/*.test.mjs"` (~10 мин, обязателен),
  `node scripts/check-plan-citations.mjs --dsh-checkout C:\Reposit\deepseek-harness\deepseek-harness`.
  Гейт — **на замороженной финальной ревизии**, с хешами до/после (превью-прогон во время чужой правки уже
  давал ложный красный).
- Бюджет: прогон **2/10** за сутки, **2** за этап (этап не объявлен); потолок этапа `10·C·D`, `C = 1,0·10⁸`
  токенов; пять стоп-условий §17 — проверяются перед каждым прогоном.
- Окружение: `node --test` без `--test-isolation=none` падает на `spawn EPERM` (раннер `scripts/run-tests.mjs`
  добавляет флаг сам, `stdio: 'inherit'`); пайп-stdio дочерних процессов заблокирован; `.tmp` содержит 543
  reparse-точки (21 ведёт в живое дерево) — рекурсивное удаление по вычисленному пути запрещено; `.work/`
  доступна на запись (проба S4: создан и удалён ровно один файл), `.tmp/` и `.analysis/` игнорируются git.

---

## 15. Риски и что осталось непроверенным

1. **Живой профиль не монтировался** (запрет владельца): «в DSH-ряду `missingSources() === []`» — записанное
   ранее допущение (`runtime-composition-instances-review.md:122`), не замер. Если реестр `agents` в живом
   профиле резолвится **после** применения строки контроллера, живое развёртывание окажется в варианте B, то
   есть **не вооружится**. Это безопасное поведение (не цикл ошибок), но его нельзя выдавать за вооружение.
2. **Порядок строк в профиле** (`agents` раньше контроллера) не проверялся; строка объявляет **нулевой**
   `inject` (S2 §4), поэтому планировщик остаётся доступен и без платформенных сервисов.
3. **Наблюдаемость на хосте ограничена:** `app` — локальная константа `apply` (`index.ts:343`), с хоста
   виден только `myworkController.info()` (`contracts/src/index.ts:47-50`); состояние вооружения доступно
   тестам и эффект-замыканию плюс строка диагностики при `diagnostics: true`. Расширение `ControllerInfo` —
   правка `packages/contracts/**`, в этот шаг не входит.
4. **Исторический долг рядом, не в объёме:** `started = false` выставляется до `await shutdownOnce()`
   (`app.ts:929-932`), поэтому конкурентный второй `start()` может собирать новое состояние, пока
   `clearComposition()` дочищает старое (S2 §6). Дефект существует до шага 3 и им не создаётся; найден при
   дизайн-проходе и назван в отчёте как наблюдение (решение владельца — заводить ли `R-NN`).
5. **Продюсеров нет ни у одного из девяти событий** (§6): восемь — `PRODUCER-UNREACHABLE` (путь есть,
   вызовов в продакшне нет), `workspace.enabled` — `NO-PRODUCER`. Значит, §16.2 в этом развёртывании работает
   только safety-путём; «кик по событию» остаётся непроверенным сквозным путём (покрывается unit-тестами
   сервиса, но не продакшн-путём). Сверх того У2 (§4.4): `taskgraph`-адаптер не является монтируемым бандлом,
   поэтому развёртывание без его строки дойдёт до предела отказов и остановится — это записывается в отчёт.
6. **Проверка живого `ctx.agents.list()`** не выполнялась ни в шаге 2, ни здесь.

---

## 16. Решения владельца — ПОЛУЧЕНЫ (один батч-вопрос 2026-10-03, все пять — рекомендованный вариант)

| № | Вопрос | Решение | Как реализуется |
|---|---|---|---|
| 1 | **Условие и контейнмент вооружения** (§4): A — страж + предел подряд-отказов; B — только страж; C — вооружать всегда | **A** | §4.3 — страж по `missingSources()`; §4.4-У1 — стартовый тик есть зонд, а не условие; `failureLimit` (5) в `packages/scheduler` |
| 2 | **Место safety reconcile** (§5): A — опциональный порт `safety` у `SchedulerDeps` на `startup`/`reconcile`; B — на каждом тике; C — свой таймер в контроллере | **A** | §5, §10.1 |
| 3 | **`config.changed`** (§8): A — записать «продюсера нет», refresh только на активации; B — подключить наблюдатель реестра сейчас | **A** | §6 п.8 (`PRODUCER-UNREACHABLE`), §8 (refresh входит в `arm()`) |
| 4 | **Триггер R-55 сработал** (§9): A — зафиксировать срабатывание, переезд отдельным слайсом; B — выполнить переезд внутри шага 3 | **A** | запись в отчёт шага 3 и в реестр §16 мастер-плана; `packages/contracts/**` этим шагом не меняется |
| 5 | **Триггер R-26 §4.2 сработал шагом 2** (§9): A — только запись «исполнителя по-прежнему нет»; B — вводить исполнителя потолков сейчас | **A** | запись в отчёт шага 3; кода не добавляет |

Открытых решений владельца по шагу 3 не осталось. Оба уточнения варианта A (У1, У2 — §4.4) внесены Lead'ом
с обоснованием и названы явно — как в шаге 2, где три уточнения контракта перечислены в §9 отчёта.
