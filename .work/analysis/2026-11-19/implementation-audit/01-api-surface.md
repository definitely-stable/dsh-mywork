# 01 — Поверхность сопряжения MyWork с DSH (API surface)

Метод: статический анализ `packages/**/src` (269 файлов .ts/.tsx/.mjs вне tests/lib/node_modules), точные `file:line`; исполняемые проверки совместимости — в `02-runtime-deployment.md` и `03-gates.md`.
Уровни: **[C]** подтверждено кодом/командой, **[R]** вывод из кода, **[G]** пробел, **[P]** предложение.

## 0. Главный вывод

**[C]** Прямых value-импортов платформенных пакетов в runtime-коде MyWork мало: `@deepseek-ai/cordis` (9 упоминаний), `@deepseek-ai/dsh-client-store` (5), по одному — `@deepseek-ai/dsh-home-paths`, `@deepseek-ai/dsh-host-product-telemetry-otel`, `@deepseek-ai/dsh-client-ui-{slots,primitives,dockkit}` (последние — только в типах/сборке клиента). Почти всё сопряжение идёт через **строковые имена ctx-сервисов**, структурные «утиные» типы и манифест пакета. Именно строковые имена и формы ответов — главный источник хрупкости при 0.2.2.

## 1. Пакетные манифесты (то, что читает платформа)

| Поле | controller | web | Anchor |
|---|---|---|---|
| name/version | `@dsh-mywork/controller` 0.1.0 | `@dsh-mywork/web` 0.1.0 | `packages/controller/package.json:2-3`; `packages/web/package.json:2-3` |
| main/exports | `./lib/index.js` | `./lib/index.js` + `./client` → `./lib/client.js` | controller :8-14; web :8-19 |
| `dsh.bundle.patch` | `./cordis.patch.yml` | `./cordis.patch.yml` | controller :19-21; web :27-28 |
| `dsh.client` | — | `{ platform: "web" }` | web :30-31 |
| `engines.dsh` | ровно `0.2.1-rc.5` | ровно `0.2.1-rc.5` | controller :28-30; web :42-44 |
| `peerDependencies` | `@deepseek-ai/cordis ^4.0.2`, `@deepseek-ai/dsh 0.2.1-rc.5` | `@deepseek-ai/dsh 0.2.1-rc.5`, `react ^18.2.0` | controller :32-34; web :38-40 |
| `dsh.dsh` (поле-функция) | **отсутствует** | отсутствует | грепом по `packages/*/package.json` |
| bundle-патчи | вставляют строку `mywork-controller` (`name: '@dsh-mywork/controller'`) | вставляют строку `mywork-web` (`name: '@dsh-mywork/web'`) | `packages/controller/cordis.patch.yml:12-13`; `packages/web/cordis.patch.yml:17-18` |

Замечания:
- **[C]** Поле `dsh.dsh` в исходниках/упакованных tarball'ах **не встречается**; контракт «engines.dsh + peer» — единственный. Установленный в живом профиле `@dsh-mywork/web` имеет **старую** форму `dsh.engines.dsh: ">=0.1.7-rc.2 <0.3.0-0"` (см. 02 §2) — т.е. манифест-контракт менялся, и оба варианта существуют в природе.
- **[C]** `engines.dsh` — ровно-версионный пин (`0.2.1-rc.5`), не диапазон. По реализации 0.2.1-rc.5 это значит «acccept только эта версия» (02 §3).

## 2. Host-сервисы платформы, которые MyWork реально использует

Все — через `ctx.get('<имя>')`, `ctx.inject([...])` или структурное приведение; конкретные имена и требования:

| # | Сервис (ctx) | Что MyWork вызывает/предполагает | MyWork anchor | Платформенный контракт, на который опирается |
|---|---|---|---|---|
| 1 | `webServer` + `connection` | `webServer.register(route)` с `{method:'exact', path, handler(req,res)}`; маршруты `/api/mywork/v1/board/{snapshot,moves,evidence,attention/resolve}`, `/api/mywork/v1/events`, `/api/mywork/v1/decisions/{pending,answer,delivery}`; `connection.requestRejection({headers}) → 401|403|undefined`; при отсутствии connection — fail-closed 503 | `packages/controller/src/index.ts:1567-1593` (inject + structural type :1568-1571, register loop :1578-1579); `web-routes.ts:106-118` (BoardRouteConnection), `:66-77` (paths), `:367-372` (fail-closed); `attention-routes.ts:37`; `decision-delivery-routes.ts:33` | `@deepseek-ai/cordis` + сервисы host-webserver/host-connection; **тип route-объекта и семантика `register` — не публичный API, а структурное совпадение** |
| 2 | `sessionController` | `inspect(id, signal)`, `resolveAgent(id)`, `create({cwd,sessionId,agentPreset})`, `list({cursor})`, `selectModel({sessionId,provider,model,reasoningEffort})`, `prompt({requestId,sessionId,mode,content})`, `cancel({sessionId})`, `follow({address,maxMessages}) : AsyncIterable<frame>`; формы `meta{id,cwd,agentPreset}`, `events[{type,seq,data}]`, `follow` snapshot/event/assistant-stream | `packages/controller/src/dsh-session.ts:86` (имя), `:202-265` (интерфейс), `:1208-1226` (mount + fail-soft warn), capability gating `:114-141` | Внутренний сервис DSH; MyWork сам объявляет «names and shapes are the controller's own» (`dsh-session.ts:196`) — фактически копия внутреннего контракта |
| 3 | `agents` | `resolveAgent`-путь + liveness: `list?()` → `DshLiveAgent{id,session,status,inbox}` | `dsh-session.ts:89, 267-307, 1298-1302` | Внутренний registry DSH |
| 4 | `commands` | runtime команд: `execute` + `attachments` | `dsh-session.ts:92, 311-321, 1229` | Внутренний command runtime |
| 5 | `tokenMeter` | `measure(session, requestHeader?) → {totalTokens, baseline:{kind:'usage',usage}, logRevision}`; вызывается в 3 местах; при отсутствии — типизированная ошибка/деградация | `packages/controller/src/index.ts:1397,1483,1637`; `budget-meter.ts:63-74, 150-174` | Публичный сервис platform token-meter (структурно: `measure`) |
| 6 | `sessions` | `ctx.sessions?.get?(id)` — необязательный lookup сессии для model-request guard | `packages/controller/src/index.ts:1486` | Скрытая привязка: значение ищется только если сервис есть, но имя не задокументировано в MyWork |
| 7 | `llm` | LLM registry → модель-каталог: перечисление провайдеров/моделей, `listModels()` (может трогать провайдера), влияние на arm scheduler | `packages/controller/src/model-catalog.ts:34` (имя), `:150` (ctx.get), `:171` (ctx.effect cleanup) | Внутренний сервис `llm` |
| 8 | `tools` | scoped-регистрация одного host-инструмента `mywork_review_verdict`: `scoped.tools.register(definition)`; if tools нет — review run завершается без вердикта (fail-soft) | `packages/controller/src/index.ts:1491-1498`; `review-run.ts:99, 678-688`; `createReviewVerdictTool` | Реестр tool'ов DSH; **форма definition — структурная** |
| 9 | `productTelemetry` | опциональный структурный probe (telemetry) | `packages/controller/src/telemetry.ts:7, 42, 369` | Публичный product telemetry |
| 10 | `slots` (client) | `slots.inject('sidebar.panellist', cb)`, `slots.inject('main', cb)`, `slots.register({name:'sidebar.panellist',id,order,label()}, Component)` и `{name:'main',key,store,inject}` | `packages/web/src/client/index.ts:36` (`export const inject = ['slots','locale']`), `:294-307` | Клиентские слоты web-GUI: имена сидений `sidebar.panellist`, `main`; форма регистрации — платформенная |
| 11 | `locale` (client) | `ctx.locale.bind(NS)`, `ctx.locale.register(NS, DICTIONARIES)`; `NS='dsh-mywork.web'` | `packages/web/src/client/index.ts:90-95, 281-291`; `locales.ts:26` | Клиентский locale-сервис; `register` — структурная форма |
| 12 | Cordis core | `Service` (публикация `myworkController`, `myworkAdapters`, `myworkClock`), `ctx.effect(...)`, `ctx.inject(...)`, `ctx.logger?.warn/info/error`, `apply(ctx, config)` | `packages/controller/src/index.ts:4-6, 1029, 1273` (apply), `1464-1476`, `1495`, `1567`; `contracts/src/index.ts:12,18,25` | `@deepseek-ai/cordis` 4.0.x — единственный публичный пакетный контракт |
| 13 | `@deepseek-ai/dsh-client-store` (client) | `defineStore({...})` → store handle, передаётся в сиденье `main` как `store` | `packages/web/src/client/index.ts:19, 71`; тонкие декларации `platform.d.ts:42-58` | Публичный client-store пакет платформы |
| 14 | `@deepseek-ai/dsh-home-paths`, `@deepseek-ai/dsh-host-product-telemetry-otel` | точечные импорты (1 файл каждый; домашние пути и otel-адаптер телеметрии) | грепом по `packages/**/src` (см. таблицу импортов в §4) | Публичные пакеты, но версии привязаны к платформе |

**[C]** Отдельно: `ctx.at`, `ctx.runtime`, `ctx.deliveries`, `ctx.epoch` в `decision-delivery.ts` — это **собственный** контекст-объект MyWork (`decision-delivery.ts:353-358`), а не Cordis ctx; в surface платформы не входит.

## 3. Публикуемые сервисы и собственные контракты (внутренний surface)

- **[C]** `myworkController` (`packages/contracts/src/index.ts:12`), `myworkClock` (:18), `myworkAdapters` (:25), класс `MyWorkControllerService extends Service` — `packages/controller/src/index.ts:1660-1677`; `apply(ctx, config)` — `:1273`; имя плагина — `:1029`.
- **[C]** Конфиг строки: `ControllerConfig` из `@dsh-mywork/core` — «row `config:` value the loader passed to `apply`» + `resolveControllerConfig(raw)` (`packages/core/src/index.ts` декларация, якорь grep: `interface ControllerConfig` в core d.ts), единственное поле сейчас — `diagnostics: boolean`; неизвестные YAML-поля валятся TypeError (fail-loud), т.е. **схема валидируется самим MyWork, не JSON-Schema платформы**. Пример строки патча — `packages/controller/cordis.patch.yml:9-13`.
- **[C]** После `apply` сервис публикуется в host-context; при выгрузке строки всё снимается одним `ctx.effect` (`index.ts:1464-1476`).

## 4. Клиентская половина (web GUI)

- **[C]** Сборка: `packages/web/scripts/build-client.mjs` собирает `lib/client.js` как **classic script**, первая строка — `window.__ModuleLoader__.load({ id, factory })` (цитата в шапке скрипта); внешними разрешены только `PLATFORM_MODULES`: `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`, `@deepseek-ai/cordis`, `@deepseek-ai/dsh-client-store`, `@deepseek-ai/dsh-client-ui-{slots,primitives,dockkit}` (скрипт :37-47). Любой иной `@deepseek-ai/*` value-import валит сборку.
- **[C]** Плагин-id для module loader = bare package name `@dsh-mywork/web`; `dsh.client.platform: web` — то, что заставляет платформу сканировать пакет (web `package.json:30-31`; комментарий `packages/web/src/index.ts:4-8`).
- **[C]** Сиденья/слоты: `sidebar.panellist` (строка в sidebar: `id`, `order`, `label()`), `main` (страница: `key`, `store`, `inject()`) — `packages/web/src/client/index.ts:294-307`; панель рисуется компонентом `BoardPanel`, глиф — `BoardGlyph`.
- **[C]** Клиентский store — `defineStore` из `@deepseek-ai/dsh-client-store` (`:19,71`), view-state в slot-store; DOM-стили вставляются собственным `<style>` (`styles.ts:1-27`), т.к. CSS-modules injector платформы не удаляет тег.
- **[C]** i18n: собственные словари ru/en (`client/locales.ts`), ключи через `ctx.locale.register(NS, DICTIONARIES)`; `zh` → en (locales.ts:1-11).
- **[C]** Browser side сам ходит на свои HTTP/SSE маршруты (`/api/mywork/v1/...`) и использует `useSyncExternalStore`, `document`/`window` — платформенных client-API (кроме slots/locale/store) не требует.

## 5. Сервисы платформы, которые MyWork **не** использует (важно для 0.2.2)

**[C]** По грепу строковых `ctx.get('…')` и `@deepseek-ai/*`-импортов в runtime-коде отсутствуют: `storage`/`checkpoint` (собственное SQLite через `node:sqlite`), `schedule`, `subagent`, `workflow`, `goal`, `plan`, `todo`, `memory` (собственный `memory-native`), `session-query`, `typert`, `deliverables`, `hooks`, `jobs` (только комментарий-обоснование в `packages/storage/src/background-jobs.ts:5`), `sessions`-сервис (кроме опционального `.get` в №6). **[R]** Значит, волна изменений 0.2.2 в этих сервисах MyWork напрямую не ломает — но и новые платформенные примитивы (checkpoint/schedule/deliverables) MyWork пока дублирует своими.

## 6. Матрица «что в 0.2.2 может сломать этот шов»

| Шов | Риск для 0.2.2 | Почему |
|---|---|---|
| `engines.dsh`/peer exact `0.2.1-rc.5` | **[C] блокер** | по текущим манифестам любой 0.2.2 отвергается обеими реализациями (02 §3); без смены пина/диапазона MyWork не смонтируется |
| `sessionController` (inspect/create/prompt/follow/…) | **[R] высокий** | внутренний сервис, форма ответов скопирована у 0.2.1-rc.5; любое переименование/смена полей ломает адаптер (`dsh-session.ts:202-265`) |
| `agents`/`commands`/`sessions.get` | **[R] средний** | необязательные, но при смене формы — молчаливая потеря liveness/guard |
| `webServer.register` + `connection.requestRejection` | **[R] средний** | структурный тип; при изменении сигнатуры/семантики 401/403 — 404/503 для всех 8 маршрутов |
| `tokenMeter.measure` | **[R] средний** | структурная форма `TokenMeasurement`; смена `baseline.kind/usage/logRevision` ломает §30-начисления |
| `tools.register(definition)` | **[R] средний** | структурная форма definition; при введении типизированного `defineTool` старый объект может не приняться |
| `llm` каталог | **[R] средний** | внутренний сервис; влияет на планирование, не на жизнь контроллера |
| client `slots` (`sidebar.panellist`,`main`), locale, client-store, `window.__ModuleLoader__` | **[R] высокий для UI** | имена сидений и протокол module loader — платформенные; при 0.2.2 смене слотов панель исчезнет без ошибки хоста |
| `productTelemetry`, `dsh-home-paths`, otel | **[R] низкий** | опциональны/изолированы |

**[G]** Точные изменения контрактов 0.2.2 в этом файле не утверждаются: это предмет W1 (`platform-delta`). Здесь зафиксирована только MyWork-сторона швов и то, где искать поломку.
