# Шаг 7 кампании Runtime Composition — «Review-путь и интегратор» (дизайн-проход)

**Роль:** Lead шага. **Режим:** дизайн (read-only по отношению к продукту; этот документ — evidence).
**База:** `main` `2670913` — checkpoint среза шага 6 (25 путей), дерево после фиксации чистое. Предыдущая база кампании `acb9f1d`.
**Решения владельца (один батч-вопрос, все шесть совпали с рекомендациями):** 0.1 — срез шага 6 зафиксирован одним коммитом (`2670913`); 0.2 — review-путь **вместе** с интегратором; 0.3 — `R-68` чинится здесь; 0.4 — reject-loop входит; 0.5 — `R-55` вне шага; 0.6 — `E-48`/`R-66` не запускать.

Замороженный контракт шага — `.tmp/runtime-composition/FREEZE-integration.md` (имена, сигнатуры, слоты, границы). Этот документ — карта местности, решения и их основания.

---

## 0. Уточнение якорей брифа (находка дизайн-прохода)

Бриф шага называет состав «по якорям `E-25…E-28`, `E-30…E-32`» и «группы D/E этапа 4». По факту (`21-STEPS-execution.md`, заголовки `^####\s+E-\d+`):
- **группа D** (MW-024, независимый review и reject-flow) = `E-19…E-24` (`:485-587`);
- **группа E** (MW-025, интегратор и завершение TaskGraph) = `E-25…E-29` (`:591-666`);
- `E-30…E-32` — это **группа F** (Task Setter, MW-026), к review/интегратору отношения не имеет.

Поэтому объём взят как **E-19…E-29** с сужением по §1/§2 брифа и решениям владельца; `E-30…E-32` в шаг не входят. Эта замена якорей названа здесь явно, а не умолчана.

---

## 1. Дизайн-проход: что установлено (read-only, 4 скаута)

Скауты работали только чтением; каждый факт ниже — с якорем.

### 1.1 Главный вывод: модули есть, композиции нет

| Модуль | Состояние | Якорь |
|---|---|---|
| `ReviewQueue` — `requestReview`/`claimReview`/`beginReviewing`/`submitVerdict`/`requestMoreEvidence`/`provideEvidence`/`approveReview`/`rejectReview`/`escalateReview`/`ruleOnAutomaticVerdict` + 10 читателей | **полный** | `packages/execution/src/review-queue.ts:646-692`, фабрика `:1112` |
| `createIntegrator` — `integrate`/`finalize`/`operation`, все зависимости инъектируемы | **полный** | `packages/execution/src/integrator.ts:480-486`, `:573`, `:449-471` |
| `transitionTask` (чистая) с веткой `awaiting-review` и событием `task.review.requested` | **полный, но без вызовов** | `packages/core/src/task.ts:179`, `:378-385` |
| Гейты: `readGateResults`, `assertGatesSatisfied`, `REVIEW_ADMISSION_REFUSAL='REVIEW_GATES_MISSING'` | **полный** | `packages/execution/src/gates-admission.ts:184`, `:248`, `:51` |
| `createAttemptGatePort` / `defineGatePolicySource` / `createArtifactGateSink` / `createGitHeadReader` | **полный, монтируется только тестами** | `packages/gate-runner/src/port.ts:202`, `policy.ts:93`, `artifact-sink.ts:125`, `runner.ts:428` |
| Очередь ревью → тик планировщика | **есть** | `packages/controller/src/review-scheduler-source.ts:29-58` |

То есть шаг — **композиционный**, как шаги 4–6: он не пишет домен заново, он доводит существующие модули до продакшн-строки.

### 1.2 Где сегодня кончается продакшн-путь

- `AttemptLaunch.launch` (`packages/controller/src/attempt-launch.ts:402`) доводит попытку до `saga.settle` (`:550`) и до записи instance-binding (`:579`), после чего возвращает `AttemptLaunchRecord` с `outcome:'launched'` и §16.2-событием (`:589`). **Состояние задачи не пишется нигде**: `graph.get` вызывается (`:392`, `:511`), `graph.transition` — нет.
- Единственные писатели графа в `packages/**`: `service.ts:782,1233` (`to:'assigned'`), `planner/src/service.ts:662`, `stall.ts:387`, `integrator.ts:632`, `review-queue.ts:1629`. **Ни один не целится в `awaiting-review`, и ни один не целится в `executing`.**
- Сток решений — `app.ts:1157-1185`: `precheck` (`:1169`) → `routingAdmit` (`:1172`) → `attemptLaunch.launch(...)` в tracked-работе (`:1177-1183`). Это и есть точка, куда встаёт `reviewLaunch.afterSettle`.
- `ReviewQueue.requestReview` (`:1642`) требует ровно `awaiting-review` (`:1675-1682`), осевшую попытку (`:1221`) и пройденные гейты (`:1656-1669`) — и не вызывается ниоткуда.

### 1.3 Находка: `assigned → executing` не производит никто

`TASK_TRANSITIONS` (`packages/core/src/task.ts:50-67`): `assigned: ['executing', …]`, `executing: ['awaiting-review', …]`. Поиск по `packages/**` даёт ровно одно упоминание `executing` как цели — саму таблицу и `mapping.ts:131` (Beads `in_progress → executing`). **Производителя перехода `assigned → executing` в дереве нет.**

Следствие: «дойти до `awaiting-review`» — это прогулка вызывающего слоя из **двух** переходов, ровно та, что уже описана прозой существующего теста `tests/worker-no-done.test.mjs:244-256` («the caller layer owns the next hops»). Шаг 7 обязан её выполнить; иначе приёмка №1 недостижима. Это зафиксировано в FREEZE §3.1 и названо в отчёте как закрытый пробел конвейера.

### 1.4 Что даёт `ReviewQueue` из коробки и чего не даёт

Даёт: состояния `queued/claimed/reviewing/needs-evidence/approved/rejected/escalated` с CAS по `revision` на таблице `review_claim` (`review-schema.ts:46`, `:1301`); независимость ревьюера (`assertReviewerIndependence`), read-only scope, вердикт-артефакт, привязку approval к `headSha`/`diffHash`, лимит петель (`DEFAULT_MAX_REVIEW_LOOPS=3`), отказ `STALE_APPROVAL`, deny-only для автоматического актора (`R-42`).

Не даёт (и это шов развёртывания, а не дефект): **исполнителя ревью-сессии**. Поиск по репозиторию `mywork-reviewer`, `REVIEW_AGENT_PRESET`, `ReviewRunScope`, `scopeOf(`, `review-session` даёт только данные — пресет `mywork-reviewer` не смонтирован, `scopeOf` (`:2348`) не имеет продакшн-потребителя. Вердикт в шаге приходит от развёртывания (человек/оператор), а не от модели; это названо в «что шаг НЕ доказывает».

### 1.5 Интегратор: всё, что ему нужно, уже существует

`IntegratorDeps` (`integrator.ts:449-471`): `store`, `git: GitPort`, `graph`, `records: IntegrationRecordPort`, `gates: IntegrationGatePort`, `escalation: IntegrationEscalationPort`, `clock`, `integrationSchemaVersion`. `GitPort` существует в контрактах (`git.ts:86-141`, шесть методов, `push` отсутствует **типом**), реализация — `worktree-adapter/src/git.ts:214` (`execFile`, `shell:false`).

**Границы `execution` не нарушаются** (стоп-условие §9.6 брифа **не срабатывает**): `packages/execution/src/**` импортирует только `node:crypto` (`integrator.ts:37`, `review-queue.ts:40`, `service.ts:28`); ни одного `node:child_process`/`node:fs`. Значит, вопрос «порт или смена границы» решается в пользу **порта**: git приходит инъекцией, ровно как задумано `R-11`-классом решений.

Чего нет: реализаций трёх портов (`records`/`gates`/`escalation`) — **ни одной в `packages/**`**; `integration-operation` не зарегистрирован в `ALLOCATED_MIGRATIONS` (`app.ts:198-233`), его аллоцируют только фикстуры тестов.

Несовпадение, требующее моста: `IntegrationGateRequest {workspaceId, cwd, strict}` (`integrator.ts:291`) ≠ `AttemptGateRequest {…, headSha}` (`contracts/src/verification.ts:221`), причём `headSha` в порту обязателен и пиннится. Мост берёт head у `GitPort.resolveHead(cwd)` (FREEZE D2).

### 1.6 `R-68`: что именно не смонтировано

`attemptGates` встречается ровно дважды: объявление опции (`app.ts:436`) и проброс в воркера (`app.ts:1527`). `packages/controller/src/index.ts` не ставит его никогда; у `packages/contracts/src/config.ts` нет поля гейтов; в `cordis.patch.yml` нет строки гейтов. `@dsh-mywork/gate-runner` — **не зависимость контроллера**. Итог: сегодня в развёртывании не может выполниться ни одна гейт-команда, и единственный достижимый вердикт `GATE_UNCONFIGURED` (`port.ts:220-222`) недостижим даже он.

Цена починки, названная владельцем заранее, измерена: конфигурационная поверхность политик + `head-reader` в строке + workspace-ребро `controller → gate-runner` в `package.json`. Ребро **разрешено** правилом композиционного корня (`tests/boundaries.test.mjs:712-714`, `:762-769`, `workspacePrefix: true`) и **не двигает** бандл-инвариант (`:263-273`: внешние — только `@deepseek-ai/cordis` + `node:*`, workspace-пакеты инлайнятся).

### 1.7 Риск платного запуска

`attemptRuntime` дефолтится в `'off'` (`index.ts:424`, `:490`); строка бандла конфигурации не несёт вовсе. Для живого вызова нужны **все** условия: `'live'` в строке, зарегистрированный `agent-runtime` (`dsh-session.ts:753-790`), **и** `attemptIsolation`, **и** `attemptContext` (иначе воркер не создаётся, `app.ts:1520`). Ни один тест не создаёт настоящую DSH-сессию: сессии — локальные заглушки (`tests/lib/attempt-fakes.mjs:273-305`, `tests/attempt-run-port.test.mjs:19`). **Дефолтная конфигурация платного вызова достичь не может** — и шаг 7 не добавляет ни одного нового пути к нему (D6 FREEZE: ревью-сессия не стартует).

---

## 2. Решения дизайна и их основания

| # | Решение | Основание |
|---|---|---|
| **D1** | Review-работа **не** маршрутизируется через admission-routing: `kind:'review'` остаётся типизированным `unrouted` | Заморожено шагом 4 (`admission-routing.ts:488-494`, пин `tests/admission-routing.test.mjs:321-347`, «критерий 7»). «Взять очередь» = `ReviewQueue.claimReview`, а не §9-сага — ровно то, что записал шаг 4. Следствие: reason `'review-path-not-composed'` перестаёт быть точной про развёртывание — **R-72**, значение не меняется (замороженная поверхность) |
| **D2** | `IntegrationGatePort` — мост над `AttemptGatePort`, head из `GitPort.resolveHead` | Типы не совпадают (§1.5); own-ness head обязателен для `GATE_HEAD_MOVED` |
| **D3** | `IntegrationEscalationPort` пишет `needs-attention` + запрос `HumanDecision` без блокирующего ожидания | `E-29`; `D14`; `00-RECON.md:284` («гейт обязан освобождать worker-сессию») |
| **D4** | Workspace-ребро `controller → gate-runner` добавляется в `devDependencies` | §1.6; `boundaries.test.mjs:712-714` прямо разрешает; бандл-инвариант не двигается |
| **D5** | Ровно одна новая аллокация — `integration-operation` (v13) | `review_claim` уже аллоцирован (=9); §1.6 плана шагов (`21-STEPS-execution.md:99-115`) запрещает литерал версии |
| **D6** | Никакой ревью-сессии: вердикт приходит от шва развёртывания | §1.4; риск платного запуска §1.7; `E-21` (пресет) вне шага |
| **D7** | Два перехода вместо одного: `assigned → executing → awaiting-review` | §1.3 |
| **D8** | Продюсеры получают якоря на строки литералов в таблицах-отображениях (`REVIEW_EVENT_BY_OUTCOME`, `INTEGRATION_EVENT_BY_STATE`) | Тот же приём, что шаг 6 (`attempt-launch.ts:88-95`); правило пина `tests/scheduler-events.test.mjs:350-361` требует литерал **в коде** и файл вне `tests/` |

---

## 3. Ожидаемые сдвиги пинов (осознанные)

| Файл:строка | Что сдвигается | Почему неизбежно |
|---|---|---|
| `scripts/smoke.mjs:182-190` | `+6 → +7`, `slice(-6) → slice(-7)`, имя `integration-operation` | D5 |
| `tests/app-store.test.mjs:90-108` | 6 → 7 ключей и версий; `slice(-6)` → `-7` | D5 |
| `tests/instance-migration.test.mjs:347-402` | `-2 → -3`, массивы изъятых имён | D5 |
| `tests/scheduler-events.test.mjs:188-193` | produced/unproduced перечисляются | три продюсера стали достижимыми |
| `tests/scheduler-events.test.mjs:263-281` | «пять недостижимых» → фильтр по `kind==='none'`; `review.requested` больше не `NO-PRODUCER` | то же |
| `tests/scheduler-events.test.mjs:362` | `claimed` перечисляется | то же |
| `tests/admission-routing.test.mjs:321-347` | **не двигается** | D1 |
| `tests/worker-no-done.test.mjs` | **не двигается** | Это утверждение контракта (`awaiting-review` достижим, `done` — нет), а не пин против шага |

---

## 4. Что шаг НЕ доказывает

1. Ревьюер-сессия не стартует: `ReviewRunScope`/`scopeOf` остаются без продакшн-потребителя.
2. `REASON_REVIEW_PATH_NOT_COMPOSED` перестаёт быть точной про развёртывание (**R-72**).
3. Живой `AttemptRunPort` — по-прежнему за тумблером `'off'`; живой git и гейты в прогоне — только фейки и `node -e`.
4. `dependency.closed` производится финализацией, но **не доставляется**: потребителя у события в продакшене нет, `.kick` не вызывается (`tests/scheduler-events.test.mjs:284-303`).
5. `E-52` (`steer`/`queue`), `R-55`, `E-48`/`R-66`, `E-24`-доставка ответа человеку (`Q-17`/`Q-19`) — вне шага.

---

## 5. Дельты после фальсификации, исполнения и ревью

**Дельта 1 — фальсификация дизайна (до исполнения), вердикт `ЧАСТИЧНО ОПРОВЕРГНУТ`.** Восемь атакованных допущений, шесть пробито; применённое — в FREEZE §7–§9. Главное: несущее допущение «гейты попытки пинятся к голове» ложно (`R-73`), ссылки на артефакты попытки недостижимы снаружи (`R-74`), вход `afterSettle` обязан решаться по durable-состоянию, а не по исходу запуска, и задачу в `approved` до шага не переводил никто — это дописано в §3.1 п.3.

**Дельта 2 — ребро зависимости (решение владельца, второй батч-вопрос).** `R-68` требует `controller → @dsh-mywork/gate-runner`; измерено, что junction'а нет, `pnpm-lock.yaml` отслеживается, а CI гоняет `--frozen-lockfile` (`.github/workflows/ci.yml:41,70,131`). Владелец выбрал **(A)**: ребро разрешено, локфайл пересобран (`corepack pnpm install --lockfile-only`, затем `--offline --ignore-scripts`). Отклонение от буквы §3 брифа названо явно; бандл-инвариант не сдвинулся (`tests/boundaries.test.mjs` остаётся 32/32, внешние — только `@deepseek-ai/cordis` + `node:*`).

**Дельта 3 — сканер границ.** Шаг впервые сделал `integrator.ts`/`review.ts`/`review-queue.ts` достижимыми из бандла, и однопроходный `scrub` рассинхронизировался на вложенном шаблонном литерале: три прозаических `from "…"` читались как импорты. Исправлено в корне: для собранных бандлов введён `bundleSpecifiersOf` (извлечение на уровне инструкции, без зависимости от состояния токенизатора), для исходников `specifiersOf` оставлен (многострочные импорты), добавлен `assertNoTemplateImport` и положительный контроль с вложенным шаблоном. Найдено слотом W-INTEGRATE, не ревью.

**Дельта 4 — reject писал нелегальное ребро.** Слот выполнил вход задачи в `reviewing` только для `approve`, поэтому `rejectReview`/`escalateReview` двигали задачу **из `awaiting-review`**, а ребра `awaiting-review → changes-requested` в домене нет (`core/src/task.ts:56`). Продовый beads-адаптер переносит запись молча, поэтому ни один тест слота этого не видел — страж рёбер был выключен «осознанно». Найдено Lead'ом при разборе отчёта слота, до независимого ревью. Исправлено: вход выполняется для всех трёх вердиктов, страж включён, мутация «убрать вход» краснит два теста. Открытым долгом записан **R-75** (очередь двигает задачу, не спрашивая доменную таблицу).

**Дельта 5 — якоря пина продюсеров.** Правка шапки `review-launch.ts` сдвинула литералы 114/115 → 118/119 и покраснила `tests/scheduler-events.test.mjs` немедленно; слот вернул длину, якоря проверены. Это ровно та хрупкость, ради которой пин читает **код**, а не комментарий: сдвиг виден сразу, а не через шаг.

---

## 6. Что шаг НЕ доказывает

1. Ревьюер-сессия не стартует: `ReviewRunScope`/`scopeOf` остаются без продакшн-потребителя — вердикт приходит от разъявлённого шва, а не из живой сессии.
2. **`R-73`**: голова попытки не фиксируется (`settleAttemptWorktree` не вызывается нигде), гейты пинятся к базе, поэтому для попытки с коммитом ни допуск ревью, ни approve не проходят. Поэтому `head-reader` в строке **не монтируется** — монтирование отвергало бы каждую такую попытку `GATE_HEAD_MOVED`. Отклонение от §0.3 брифа названо; сам дефект требует отдельного слайса в `worktree-adapter` + `worker`.
3. **`R-74`**: ссылки на артефакты попытки недостижимы из durable-состояния, поэтому пакет доказательств — **шов развёртывания** (`ReviewEvidencePort`), а не вывод из строки попытки.
4. **`R-72`**: причина `'review-path-not-composed'` перестаёт быть точной про развёртывание (значение не менялось — замороженная поверхность шага 4).
5. **`R-75`**: очередь двигает задачу, не спрашивая `core.TASK_TRANSITIONS`.
6. **`R-76`** (найдено слотом W-E2E, подтверждено независимым ревью): **привязка попытки не пишется в граф**, поэтому `assigned → executing` в развёртывании на Beads недостижим — `assertTaskInvariants` отказывает задаче в `assigned` без `activeAttemptId` (`core/src/task.ts:147-154`) **до** чтения привязки из команды (`:263` против `:275`), у `TaskGraphPort.transition` поля привязки нет (`contracts/src/taskgraph.ts:179-197`), проекция саги в `assigned` несёт только `expectedAssignee` (`execution/src/service.ts:787`), а beads-адаптер слова `activeAttemptId` не содержит вовсе. Поэтому приёмка №1 («задача доходит до `awaiting-review`») доказана **на согласованной фикстуре графа**, а несогласованный граф пиннится негативным контролем как `TASK_CONFLICT`. Рабочий вариант правки — один: проекция саги (или адаптер) записывает привязку; вариант «поле в порту» не спасает (см. `R-76` в реестре).
7. **`R-77`**: у скомпонованного пути нет входа у развёртывания — поверхности `reviewPath`/`integration` несут снимки, но не глаголы, поэтому `rule`/`integrate`/`finalize` вызываются только сборкой того же набора фабрик (они экспортированы) над тем же durable-состоянием.
8. `dependency.closed` производится финализацией, но **не доставляется**: `.kick` не вызывается нигде (пин `tests/scheduler-events.test.mjs:284-303`), потребителя у события в продакшене нет.
9. Живой `AttemptRunPort` — за тумблером `'off'`; живой git и гейты в прогоне — фейки и `node -e`.
10. `E-52`, `R-55`, `E-48`/`R-66`, `E-24`-доставка ответа человеку (`Q-17`/`Q-19`) — вне шага.

