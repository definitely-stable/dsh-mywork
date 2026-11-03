# Readiness matrix B/Q на HEAD `0b64a0a` (T01, 2026-11-03)

Построчная сверка шагов `22-STEPS-surface.md` (B-01…B-48, B-04L/B-05L, B-30a/B-39a) и `23-STEPS-quality.md` (Q-01…Q-47) с кодом. Заменяет групповые оценки §6 [плана 24](../24-STAGE5-CONTINUATION-2026-11-02.md) как источник текущего статуса; §6 не переписывается.

**Метод.** Каждый шаг: цель и критерии приёмки → экспорт (file:line) → наличие **production-вызова** в поставляемой композиции (`controller/src/index.ts` `apply()`, `controller/src/app.ts`, клиент `web/src/client/index.ts`, CI) → тесты, покрывающие критерии. Четыре диапазона сверены независимо; ключевые утверждения перепроверены поиском по `packages/*/src` (например, `SessionLink`, `board.view.revised`, `applyWorkerSurface`, `createMemoryFabric(`, `createAttemptContextPort(`, `stepBudget(`/`chargeConsumption(` встречаются только в объявлениях и тестах; `WorkType`/`FinishCriteria` — нигде). Прогнанные профильные наборы — все PASS (доска 209/209, UI 106/106, Q-наборы 123+17+72).

**Статусы.** **готово** — реализация + тесты критериев + production-вызов там, где критерий о поставке. **частично** — названный критерий не выполнен или есть только библиотека/ручная тестовая композиция. **новое** — нет реализации. **не выбран** — альтернатива, отвергнутая решением. **истор.** — шаг утратил смысл.

## Итог

| Ряд | готово | частично | новое | не выбран | истор. | всего |
|---|---|---|---|---|---|---|
| B | 19 | 16 | 13 | 4 | 1 | 53 |
| Q | 8 | 20 | 19 | 0 | 0 | 47 |

Q пересчитан после T06-A/T07-A ([evidence](stage5-t06a-t07a-2026-11-03.md)): Q-09/11/12/14 — «готово», Q-07/10/13/15/16 — «частично»; после T06-B ([evidence](stage5-t06b-2026-11-03.md)) Q-04 — «частично»; после T07-B ([evidence](stage5-t07b-2026-11-03.md)) Q-19 — «частично». Счёт учитывает и закрытие четырёх пробелов очереди (см. ниже): B-17 и Q-36 стали «частично», Q-35 — «готово», B-14 остаётся «частично» только из-за авторизации актора. До закрытия: B 19/15/14/4/1, Q 3/14/30.

Главная причина «частично»: путь попытки в поставке fail-closed — `apply()` (`index.ts:682-694`) не передаёт `attemptIsolation`, `attemptContext`, `reviewEvidence`, `integrationAttention`, `tokenMeter`, поэтому библиотечные контекст, память, бюджет, worker-surface и attention не имеют production-потребителя (§4.2 плана подтверждён).

## B — поверхность

| ID | Статус | Ключевое доказательство | Остаток → задача |
|---|---|---|---|
| B-01 | истор. | Артефактов базовой линии нет; D02=C записан в ADR-030:36-38; роль baseline выполняет `stage5-m0-2026-11-02.md` | — |
| B-01a | готово | `web/package.json` (`exports['./client']`, `dsh.client`); `tests/ui-package.test.mjs` | — |
| B-02 | готово | Layout вне контракта: `web/src/client/board/layout.ts:23,33`; `BOARD_ZONE_ROWS/ICONS` удалены (сетки 3×3 нет) | — |
| B-03 | частично | Тип `BoardAttention` (`contracts/src/board.ts:438`); писателя нет: `board-store` пишет `attention_json = NULL`; валидации `reason` нет | T07, T10 |
| B-04 | готово | `web/src/client/board/lanes.ts` (16→7); `tests/web-board.test.mjs` «B-04…» | — |
| B-04L | не выбран | D02=C; контракт хранит 9 зон | — |
| B-05 | частично | Тест-замок 7 полос есть; приёмки `MW-049.md:21` («девять панелей 3x3»), `MW-053.md:21`, C-42 не сведены с 7 полосами | T20 (правка карточек) |
| B-05L | не выбран | D02=C | — |
| B-06 | готово | `RezoneTarget`/`CARD_COMMANDS` без `board.move`; `tests/board-rezone.test.mjs` | — |
| B-07 | готово | `core/src/board-resolve.ts:192`, production `board-commands.ts`; `tests/board-resolver.test.mjs` | — |
| B-08 | готово | Проверка согласованности первой (`board-resolve.ts:110-117`) | — |
| B-09 | новое | `SessionLink` — только объявление `contracts/src/board.ts:390`; поля на карточке, писателя, тестов нет | T10 |
| B-10 | готово | `core/src/board.ts` `panelStateFor`; `tests/board-panel-states.test.mjs`; `includeClosed` сознательно не введён | — |
| B-11 | частично | Правило ревизии и курсора есть; единственность писателя `boardRevision` не доказана: memo пишет read-side без проверки аренды (S5-11) | T11 |
| B-12 | готово | Миграция через аллокатор (`app.ts`); S5-01 закрыт (`692d7d5` + ревью-исправления) | — |
| B-13 | готово | `createBoardReadService`; S5-02 закрыт; `attemptsOf` в production не подключён | T10 |
| B-14 | частично | CAS/idempotency/recovery есть; (е/ж) закрыты: `board.placement.changed` пишется в outbox той же транзакцией, что строки и запись хода (`board-store.ts` `writePlacements`, `board-commands.ts` `placementChanged`), без `exactState`/причины; `board.view.revised` ходом не пишется по ADR017 (ход меняет место, не определение вида); `tests/board-commands.test.mjs` (5). Нет авторизации актора (д) | T07/T15 (актор) |
| B-15 | готово | SSE-кадр без карточек, курсор, heartbeat (`web-routes.ts`); `tests/web-routes.test.mjs` | S5-08 (backlog медленного клиента) → T11 |
| B-16 | готово | degraded/empty/unavailable (`board-read.ts`); `tests/board-read.test.mjs`, `board-mount.test.mjs` | — |
| B-17 | частично | Null adapter: `TaskBoardPort` в contracts, `nullTaskBoardRegistration()` (`board-adapters.ts`) — все возможности `false`, вызовы → `CAPABILITY_UNSUPPORTED`; `commonAdapterChecks` 8/8 без пропусков (`tests/board-adapters.test.mjs`). В embedded-строке не регистрируется: там есть настоящая доска. Нет read-only legacy adapter | T14 (legacy) |
| B-18 | готово | `ctx.inject(['webServer','connection'])` (`index.ts`) вместо буквального `export const inject`; точный peer rc.5 | — |
| B-19 | частично | Envelope/лимиты/idempotency для `POST /board/moves`; `ApiRequest<T>` не объявлен; прочих маршрутов `/v1` нет | T07/T08, T13, T14 |
| B-20 | готово | R2: `webServer.register` + платформенный `connection.requestRejection` (`web-routes.ts:296-320`); тесты fence 401/403/503 | Live-повтор на rc.5 → T19 |
| B-21 | не выбран | D01=R2 | — |
| B-22 | не выбран | D01=R2 | — |
| B-23 | новое | CLI нет | T08, T17 |
| B-24 | готово | Манифест клиентской строки, `cordis.patch.yml`; `tests/ui-package.test.mjs:134,202`; `dsh.client.inject/external` не объявлены (необязательны) | Clean-machine mount → T19 |
| B-25 | готово | `web/scripts/build-client.mjs` (lazy-CJS, externals); `tests/ui-package.test.mjs:163` | T19 |
| B-26 | готово | Слоты под `ctx.effect` (`web/src/client/index.ts:160-178`); `tests/web-board.test.mjs:306` | GUI-проверка выгрузки → T19 |
| B-27 | готово | Только `data-mw-*`; скан исходников и бандла `tests/ui-attributes.test.mjs:99` | — |
| B-28 | готово | Слот-`store` с persist (`web/src/client/index.ts:55-68`) | Selection/filters → T12 |
| B-29 | частично | Мост токенов, медиа-запросы, ru/en; `ThemeCapability`/`resolveSurfacePolicy` клиентом не используются; нет теста 5 режимов и смены локали без ремонтажа | T12, T19 |
| B-30 | частично | Полосы, strip ≤1100 px; `list` — не таблица; Overview без счётчиков/глубины/расхода; нет 1024×768 | T11, T12, T19 |
| B-31 | частично | Анатомия карточки есть; `attemptCount`/`attention` в поставке не производятся; нет WIP, stale на карточке, возраста | T08, T10, T12 |
| B-32 | новое | Нет DOM-замеров и виртуализации; `probe-board-scale` — только backend | T11 |
| B-33 | частично | degraded/recovery/paused есть; `legacy-cutover` нет | T14, T19 |
| B-34 | частично | Клавиатурное перемещение и batch API есть; нет multi-select и bulk-панели, клиент batch не вызывает | T12 |
| B-35 | готово | DnD через резолвер, только легальные цели, причина для blocked/cancelled; `tests/web-moves.test.mjs`; живой прогон в `stage5-board-commands-slice.md` §8.2 | Доступность → T12 |
| B-36 | частично | Только inline `CardDetails`; detail panel и session link нет | T10 |
| B-37 | частично | Причина рендерится; producer `attention` нет; `task.resolve-attention`/`task.stop-and-cancel` — только литералы | T07, T08, T09 |
| B-38 | новое | Graph/calendar нет | T13 |
| B-39 | частично | Медиа-запросы, Tab-достижимость; нет a11y-матрицы и замеров контраста | T12, T19 |
| B-30a | частично | Записанного GUI-отчёта (ширины, perf, скриншоты баннеров) нет; стенд вне git | T12, T19 |
| B-39a | частично | Записанной матрицы темы/доступности нет; только light/dark без замеров | T12, T19 |
| B-40 | новое | Legacy reader нет | T14 |
| B-41 | новое | Мастер импорта нет; `import.committed` без producer | T14 |
| B-42 | новое | Исполнение запрещено кампанией; `tests/cutover-preconditions.test.mjs` тоже нет | T19 (пакет), cutover — отдельная разрешённая операция |
| B-43 | новое | Перечня 33 сценариев и `tests/acceptance.test.mjs` нет | T20 |
| B-44 | новое | Проверочного прогона импорта нет | T14 |
| B-45 | новое | Блокер не переоформлен (`MW-043.md:4`, `INDEX.md:81` содержат MW-011); сущности идеи нет | T13 (+ правка карточки) |
| B-46 | новое | UI Team/Settings нет | T15 |
| B-47 | новое | UI Role Lab/Activity нет | T15 |
| B-48 | новое | Редактор workflow нет | T16 |

## Q — качество и эксплуатация

| ID | Статус | Ключевое доказательство | Остаток → задача |
|---|---|---|---|
| Q-01 | частично | Снапшот доходит до модели: промпт сессии = промпт попытки + каноническая сборка снапшота (`execution/src/context-payload.ts`, `assembleContextPrompt`), hash контекста и промпта — в `worker-report` (T06-A, `tests/attempt-context-payload.test.mjs`). Порт контекста без production-вызова | T05-A (binding) |
| Q-02 | частично | Skill provider (`core/src/skill.ts:639`) не подключён ни к одному порту попытки | T06, T05-A |
| Q-03 | частично | Фабрика памяти без вызова вне core; плагин памяти регистрирует провайдер напрямую (`beads-adapter/src/memory-plugin.ts:108-114`) | T06 |
| Q-04 | частично | Долговечный провайдер над SQLite-хранилищем MyWork (`memory-native/src/store-provider.ts`, схема `memory-records` от аллокатора): записи, последовательность id и ревизии §35 переживают рестарт; conformance §39 без провалов (T06-B, `tests/memory-sqlite.test.mjs`). Фабрика с ним в поставке не собрана, проверки при монтировании нет | T05-A (binding) |
| Q-05 | частично | Conformance есть; real-bd memory suite при отсутствии `bd` пропускается, `MYWORK_REQUIRE_BEADS` его не касается | T06, T17 |
| Q-06 | частично | Resume читает исходный артефакт по id, проверяет hash и не материализует заново; результат не зависит от вытеснения пинов (>64) и холодного рестарта (T06-A). Нет снапшота / подмена / не JSON / чужая попытка → отказ без fallback. Таблицы окон нет | T06, T05 |
| Q-07 | частично | Граница payload 512 KiB: превышение → `CONTEXT_BUDGET_EXCEEDED`, без обрезки (T06-A). Байтовых бюджетов отбора по источникам нет | T06 |
| Q-08 | новое | `SessionLink` без producer | T10 |
| Q-09 | готово | `contracts/src/human-decision.ts`; коды `GATE_EXPIRED`, `GATE_CANCELLED`, `GATE_ALREADY_ANSWERED`, `OPERATION_ID_REUSED` (замена = `cancelled` + `replacedBy`, отдельного `superseded`/`GATE_SUPERSEDED` нет по плану 24 и ADR-034, дополнение 2026-11-03) | — |
| Q-10 | частично | `gate.asked` в аудите и событиях (T07-A); `human-decision-pending` в причинах внимания нет | producer и причина → T08/T10 |
| Q-11 | готово | `core/src/human-decision.ts`: переходы, open/answer/expire/cancel/pending без хранилища | — |
| Q-12 | готово | Таблица `human_decision`, миграция `human-decision` от аллокатора (`controller/src/human-decision-schema.ts`, `app.ts`) | — |
| Q-13 | частично | `decideDecision`: `STALE_REVISION`, `LEASE_LOST` (и без держателя lease), `STALE_APPROVAL` по head; ревизия и epoch обязательны, решение о head без прочитанного head не принимается ([ревью](review-stage5-t06-t07-2026-11-03.md)); store не смонтирован в корень композиции, HTTP/UI-адаптера нет | T08 |
| Q-14 | готово | Порядок: workspace → `operationId`+digest (replay через смену epoch/рестарт, `OPERATION_ID_REUSED`) → актор/состояние/ревизия/epoch/head/дедлайн; negative control | — |
| Q-15 | частично | `gate.asked`/`gate.decided` с артефактом записи (актор, привязки) в одной транзакции со строкой и outbox; `human.override` (отмена автоматического решения) не используется | T08 |
| Q-16 | частично | `tests/human-decision.test.mjs` (18); `needs-attention` при истечении и доставка — нет | T08 |
| Q-17 | новое | Доставки ответа нет; выбор steer/queue (`dsh-session.ts:852-857`) — предпосылка | T08, T06 |
| Q-18 | новое | `DiscussionMessage` и маршрутов нет | T08, T10 |
| Q-19 | частично | Состояние `waiting-human` (попытка и ресурс), переходы `running ⇄ waiting-human` и выходы `timed-out/cancelled/revoked/stale`, заряд «попытка да, слот/LLM/инструмент нет», детектор зависаний его не трогает, таблицы перестроены миграциями (T07-B, `tests/attempt-waiting-human.test.mjs`). Вызова yield/доставки в рантайме нет; `applyWorkerSurface` без production-вызова. Требования к yield из ревью (лиз против §49, заряд пула в резервациях, повторный запуск) — в [ревью](review-stage5-t06-t07-2026-11-03.md) | T08, T05 |
| Q-20 | новое | `WorkType`/`FINISH_CRITERIA` нет | T09 |
| Q-21 | новое | `FINISH_CRITERIA_UNMET` нет | T09 |
| Q-22 | новое | `ARTIFACT_KINDS` = 13, трёх нужных нет; не-Git интеграторов нет | T09 |
| Q-23 | новое | Нет WorkType и HumanDecision | T09 |
| Q-24 | новое | Learner нет; `applyStrategyLearning` без production-вызова, `work_proposal` — не кандидат обучения | T18 |
| Q-25 | новое | Только словарь (`maxOptimizerCostPerDay`, `optimizer.promoted`) | T18 |
| Q-26 | новое | Носитель background jobs есть, optimizer нет | T18 |
| Q-27 | частично | `emitProductEvent` (`controller/src/telemetry.ts:340`) без production-вызова | T05, T17 |
| Q-28 | новое | `metrics.ts` нет; `budgetMeter` в поставке `undefined`; `chargeConsumption` без вызова | T05-C, T17 |
| Q-29 | новое | Счётчика in-flight вызовов модели нет; `llm-limit` — наблюдаемое насыщение | T05-C |
| Q-30 | частично | `stepBudget`/лимиты — библиотека; в production только admission по ledgers без начисления; `HumanDecision` нет | T05-C, T07 |
| Q-31 | новое | Doctor нет | T17 |
| Q-32 | готово | `resolveBeadsLaunch`/runner/`probeBeads`; CI `beads-backend` с `MYWORK_REQUIRE_BEADS` | Печать пробы в doctor → T17 |
| Q-33 | новое | `runConformance` только из тестов; команды и матрицы нет | T17 |
| Q-34 | готово | `SESSION_REFUSAL_REASONS`, `mountDshRuntime` в `apply()`; `tests/session-conformance.test.mjs` (8) | — |
| Q-35 | готово | `model-not-routable` из `UNKNOWN_MODEL` (`core/src/routing.ts`); по решению (D20, уточнение 2026-11-03) отдельного порта нет, а пустой `listModels` не отказ — каталог в rc.5 advisory; закреплено `tests/model-availability.test.mjs` | Схлопывание причин в `route-unavailable` → T05 |
| Q-36 | частично | `controller/src/invariant.ts` + код `INVARIANT_VIOLATED`; три инварианта над строками хранилища: завершённая попытка ⇒ снапшот контекста (а), состояние попытки ⇔ `settled_at` и только словарь жизненного цикла (в), решение гейта ⇒ аудит `gate.decided` (г); проверка при монтировании, нарушение в лог с владельцем; шов платформы не используется; `tests/invariants-runtime.test.mjs` (7). (б) «память только через fabric» носителя не имеет: у MyWork нет своих записей памяти | (б) → Q-03/T06; doctor-поверхность → T17 |
| Q-37 | частично | Allowlist — библиотека; worker scope в поставке — только preset/permission (`attempt-run.ts:130`) | T05, T08 |
| Q-38 | частично | Deny-only auto-review в production (`execution/src/review-queue.ts:1478-1530`); гейтовой половины нет | T07, T08 |
| Q-39 | новое | Тела не сканируются; `assertNoSecretMaterial` только для метаданных | T06, T14, T17 |
| Q-40 | частично | Примитивы retention — библиотека; в production только retention `board_operation` (T02) | T07, T17 |
| Q-41 | новое | Recovery открытых решений нет | T07, T08, T06 |
| Q-42 | готово | Канонический список + journal verify (`app.ts`, `storage/src/store.ts`, `migrations.ts`); тесты storage | — |
| Q-43 | новое | Evidence export нет | T17 |
| Q-44 | новое | Import/repair нет | T17, T14 |
| Q-45 | частично | Пины, `engines ^24.22.1`, `files`, профильный CI-job; beads-adapter `private` без `dsh.bundle`; матрица F-50 не пересчитана для rc.5 | T19 |
| Q-46 | частично | Jobs и тег `v0.1.0-m1` есть; зелёный удалённый прогон не подтверждён | T20 |
| Q-47 | новое | Отчёта приёмки operational v0.1 нет | T20 |

## Пробелы очереди T01–T22

Четыре остатка, которых не покрывала ни одна задача плана 24, закрыты 2026-11-03 ([evidence](stage5-gaps-2026-11-03.md)):

1. **B-14 (е/ж)** — событие `board.placement.changed` пишется в outbox; `board.view.revised` оставлен за правкой определения вида (таких команд пока нет).
2. **B-17** — Null adapter объявлен и проходит conformance; legacy reader остаётся за T14.
3. **Q-36** — собственные runtime-инварианты, код `INVARIANT_VIOLATED`; строка 6 матрицы Q-47 получила тест, строка 6а (`tests/invariants.test.mjs`, MW-039) — нет.
4. **Q-35** — решение: порт не вводится, пустой `listModels` не отказ (D20, уточнение 2026-11-03).

## Уточнения к §6 плана 24

- §6.1 называет «работающими» B-29/B-30/B-31/B-33 — фактически частично (см. таблицу). Утверждение «локальные ручные прогоны H есть» для B-39/B-30a/B-39a не подкреплено записанными отчётами.
- §6.2: Q-04, Q-07, Q-08, Q-28, Q-29, Q-36, Q-39 — **новое**, не «есть/проверить»; Q-09…Q-19 — новое, кроме Q-10 (частично).
- Остатки S5-01/S5-02 в строках B-12…B-16 закрыты в этой кампании; остаются S5-08 и S5-11 (T11).
- Якоря §4.2 сдвинулись: `index.ts:653` → `:682`, `worker.ts:851` → `:858-878`; содержание подтверждено.
