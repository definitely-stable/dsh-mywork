# Слайс `instances` Runtime Composition: привязка живой DSH-сессии к durable MyWork AgentIdentity

- **База:** `main`, HEAD `5e67f53`; чекаут платформы `C:\Reposit\deepseek-harness\deepseek-harness` (DSH `0.2.0-rc.2`).
  **Дата:** 2026-10-03. **Исполнитель:** `r50-scout` (task-8). Режим read-only: единственный созданный файл — этот.
- **Предмет:** источник `instances` (`SchedulerInstanceObservation`, `packages/contracts/src/scheduler.ts:277-290`) для
  `SchedulerTickInput.instances` (`:388`) — тот единственный источник, который PR #5 запретил выдумывать
  (`.work/plan-v0.3/evidence/runtime-review-automation-invariant.md:53-71`; `packages/controller/src/app.ts:456-465`).
- **Состояние дерева:** трое пишут параллельно. Файлы `packages/controller/src/scheduler-sources.ts`, `team-state.ts`,
  `team-state-schema.ts`, `tests/scheduler-sources.test.mjs`, `tests/team-state.test.mjs` **не отслеживаются git**
  (untracked) и находятся в работе у соседних задач; прочитаны как снимок, их содержимое может измениться.
  Методическая оговорка: `git grep` их **не** видит (ищет только индексированные файлы) — для них использован `read`.

---

## Вердикт

**Привязки «живая сессия → durable AgentIdentity» не существует ни в платформе, ни в MyWork; её нельзя вывести из
доступного шва, её нужно записать.** Платформа даёт ровно три вещи: список живых сессий (`ctx.agents.list()` → объекты
с одним полем `id: SessionId`, `core/agent/src/types.ts:14-18`), двузначный статус (`AgentStatus = 'idle' | 'running'`,
`runtime-types.ts:109`) и членство сессии в *платформенном* workspace (`Workspace.sessionIds`,
`workspace/workspace/src/types.ts:91`). Ни одна из них не несёт MyWork-идентичность, пул, роль или состояние §15.

**Рекомендуемый вариант — V1: durable-таблица привязки в `controller.sqlite` рядом с team-state, записываемая тем же
кодом, который запускает прогон, и читаемая с проверкой живости через `ctx.agents.get(sessionId)`.**

- Только V1 отвечает на вопрос «которая живая сессия — какая durable-идентичность, **сейчас**, после перезапуска
  процесса» без единого выдуманного поля. Она же опирается на уже существующую authority-строку
  `agent.session-ids` (`packages/contracts/src/authority.ts:118`, владелец `mywork-db`, `projection: false`).
- `sessionRefs` на `AgentIdentity` (V2) — **история использования**, не живая привязка: поле документировано как
  «Sessions this identity used» (`packages/contracts/src/team.ts:244-245`) и не может отличить живую сессию от сорока
  отработавших; `attemptId`/`instanceId`/`sessionId` на identity **прямо запрещены**
  (`IDENTITY_RUNTIME_FIELDS`, `team.ts:267-274`). Годится как аудит-след, не как источник планировщика.
- In-memory реестр (V3) после перезапуска контроллера **теряет привязки, тогда как сессии остаются живыми**
  (`ctx.agents.list()` переживает перезапуск плагина) → планировщик увидел бы «инстансов нет» при работающей работе,
  то есть ровно тот false-zero, ради запрета которого построена проекция (`scheduler-state.ts:8-12`). Как кэш — да,
  как authority — нет.
- **`ResourceState` сегодня не производит никто** (§4): ни платформа (2 состояния, `runtime-types.ts:109`; 4 семейства
  активности только на waterfall-событии архивации, `workspace/workspace/src/index.ts:118-148`), ни собственный порт
  MyWork (один boolean `running`, `packages/contracts/src/agent-runtime.ts:123-137`). Ядро прямо говорит, кто обязан:
  «**the runtime that starts the activity** enforces the ceiling itself (§18.2)» (`packages/core/src/scheduler.ts:22-29`).
  Это **отдельное решение владельца** (§6, п.3): слайс `instances` без производителя состояний либо небезопасен
  (недосчёт занятости → передопуск), либо должен включать этот производитель.
- **Типизированный отказ обязателен ровно в одном классе случаев:** противоречие durable-состоянию (сессия, которую
  MyWork записал, чья строка идентичности/блюпринта исчезла), и «источник не собран». Живая сессия, которую MyWork
  **не** запускал (например, интерактивная сессия пользователя), — это не инстанс MyWork и не ошибка: она не попадает
  в наблюдение, а её количество — диагностика, а не подставленное `pool`/`role`.

---

## 1. Шов: что доступно сегодня

### 1.1. Платформа (чекаут DSH `0.2.0-rc.2`)

| Что | Точный тип / метод | Файл:строка |
|---|---|---|
| Сервис агентов в контексте | `declare module '@deepseek-ai/cordis' { interface Context { agents: AgentRegistry } }` | `packages/core/agent/src/index.ts:27-30` |
| Публичное значение живого агента | `interface Agent { readonly id: SessionId }` — **одно поле** | `packages/core/agent/src/types.ts:14-18` |
| Реестр: получить по сессии | `get(id: SessionId): Agent \| undefined` | `packages/core/agent/src/index.ts:566` |
| Реестр: перечислить живых | `list(): Agent[]` (порядок регистрации, свежий массив) | `packages/core/agent/src/index.ts:586-588` |
| Реестр: только корневые | `roots(): Agent[]` (без владельца-агента; durable-линия не влияет) | `packages/core/agent/src/index.ts:596-600` |
| Реестр: владелец рантайма | `isOwnedBy(id: SessionId, owner: Agent): boolean` | `packages/core/agent/src/index.ts:578-580` |
| Реестр: инициатор текущего async-контекста | `currentInitiator(): Agent \| undefined`, `requireInitiator(): Agent` | `packages/core/agent/src/index.ts:295`, `:308` |
| Реестр: создать/возобновить агента | `create(options: CreateAgentOptions)`, `resume(options: ResumeAgentOptions)` | `packages/core/agent/src/index.ts:391`, `:410` |
| Рантайм-грань агента (то, что видно только через value) | `interface Agent { options; session; inbox; status; ctx }` | `packages/core/agent/src/runtime-types.ts:163-174` (реэкспорт: `index.ts:19`) |
| Жизненный статус | `type AgentStatus = 'idle' \| 'running'`; событие `'agent/status'` на каждом переходе | `runtime-types.ts:109`, `:171`, `:280` |
| Инвариант статуса | повторный переход в тот же статус — отказ | `packages/core/agent/src/invariant.ts:17-20` |
| Сервис workspace'ов | `Context { workspaceRegistry: WorkspaceRegistry }` | `packages/workspace/workspace/src/index.ts:113-116` |
| Реестр workspace'ов | `get(id)`, `list(): Workspace[]` | `workspace/workspace/src/index.ts:280`, `:290` |
| Значение workspace | `{ id, path, title, createdAt, updatedAt, sessionIds }` | `workspace/workspace/src/types.ts:63-91` |
| Правило членства | сессия входит, только если её id в списке **и** канонический `cwd` из заголовка сессии равен `path` workspace'а | `workspace/workspace/src/types.ts:57-61`, `:83-90` |
| Активность сессий | `workspace/session-activity` (waterfall, только перед архивацией) и `workspace/session-stop` | `workspace/workspace/src/index.ts:118-148` |
| Семейства активности | `turn` (реестр агентов), `job`, `subagent`, `schedule`; `SessionActivity { kind, items? }` | `workspace/workspace/src/types.ts:25-34`, `:51-55` |
| Заголовок сессии | `SessionHeader { version, id, createdAt, cwd?, parentSession?, isSeeded, … }` — MyWork-идентичности нет | `packages/core/session/src/types.ts` (интерфейс `SessionHeader`) |

### 1.2. Привязка контроллера (`packages/controller/src/dsh-session.ts`)

| Что | Значение | Строка |
|---|---|---|
| Имена сервисов | `DSH_SESSION_SERVICE='sessionController'`, `DSH_AGENTS_SERVICE='agents'`, `DSH_COMMANDS_SERVICE='commands'` | `:69`, `:72`, `:75` |
| Объявленная грань агента | `interface DshAgent { readonly session: { readonly id: string } }` — только id сессии | `:233-236` |
| Объявленная грань реестра | `interface DshAgentRegistry { get(sessionId): DshAgent \| undefined }` — **только `get`** | `:239-242` |
| Что несёт API | `DshSessionApi { controller, agents?, commands?, mintRequestId? }` | `:261-270` |
| Монтирование | `mountDshRuntime`: `ctx.get('agents')` → `agents` включается, только если `isAgentRegistry` | `:729-749`, в частности `:743`, `:747` |
| Проверка реестра | `typeof value.get === 'function'` — и всё | `:786-789` |
| Заголовок в follow-кадре | `DshWireHeader { id, agentPreset? }` — **preset, не роль и не идентичность** | `:152-156`, `:158-166` |
| Осознанно не читается | адаптер не читает `header` («the session's own identity and preset, which this port never reports») | `:813-814` |
| Порт рантайма | `class DshAgentRuntime implements AgentRuntimePort` | `:488` |

То есть сегодняшний шов контроллера даёт **функцию «sessionId → живой DshAgent»**, и больше ничего: ни `list()`, ни
`status`, ни `session`, ни заголовка. Расширить его структурно можно (реестр уже получается как живой объект
платформы), но каждое такое расширение — правка `DshAgent`/`DshAgentRegistry` и его структурной проверки.

### 1.3. Что даёт `ctx.workspaceRegistry`

- Платформенный `WorkspaceId` (uuid, «never the path», `types.ts:12-16`), `path` (канонический `realpath`), `title`,
  временные метки и `sessionIds` — **кандидатный, валидированный по заголовку** список сессий.
- Активность — **только события** (`workspace/session-activity` — waterfall «что ещё работает перед архивацией»;
  `workspace/session-stop` — просьба остановить). **Метода опроса активности нет** — планировщик не может «прочитать»
  её из реестра, он может только диспатчить событие, контракт которого привязан к архивации.
- Чего не даёт: политику MyWork (enabled, ростер, пулы, лимиты, доли, бюджеты, реестры) — это уже зафиксировано
  PR #5 (`runtime-review-automation-invariant.md:57-61`).

### 1.4. Наблюдённые отрицания (чего в шве нет)

- **Ни одного места**, где платформа или контроллер связывают `SessionId` с MyWork `AgentId`:
  `git grep -n 'AgentIdentity' -- packages/controller/src` → **0 совпадений, exit 1**, а `DshAgentRegistry`
  объявляет один метод (`:239-242`).
- **Ни одного производителя** `SchedulerInstanceObservation`: значение словаря `instances` встречается только как
  поле контрактов/потребителя (`contracts/scheduler.ts:388`, `scheduler-state.ts:42,67,135`, `scheduler/service.ts:97,368`),
  а в композиционном корне источник **намеренно не подключён** (`app.ts:284-287`, `:456-465`).
- **Ни одного потребителя** `AgentRuntimePort` в продакшене: он объявлен (`contracts/agent-runtime.ts:223`),
  регистрируется (`dsh-session.ts:760-766`) и фейкуется в SDK (`adapter-sdk/src/testing.ts:332`), но ни один
  продакшн-путь не вызывает `start`/`resume`/`status`. Драйвер прогона — будущая карточка.
- **Ни одного писателя** durable-домена `attempt.current` (владелец `mywork-db`, `packages/contracts/src/authority.ts:116`):
  строка матрицы есть, записи нет (`git grep 'attempt.current' -- packages` → только
  `packages/contracts/src/authority.ts:53,116`, exit 0). Маршрутизация решения планировщика в
  §9-сагу — отдельная карточка (`app.ts:481-490`).

---

## 2. Провенанс полей `SchedulerInstanceObservation` (`contracts/scheduler.ts:277-290`)

| Поле | Тип | Источник сегодня | Где именно |
|---|---|---|---|
| `instanceId` | `AgentInstanceId` (`ids.ts:33`, брендированная строка) | **Источника нет.** `AgentInstance` существует как контракт (`team.ts:335-346`), но рантайм-хендлы не хранятся на identity (`:331-334`), а `instanceId` прямо запрещён на durable-идентичности (`IDENTITY_RUNTIME_FIELDS:267-274`). Слайс обязан **сам минтить** id инстанса там, где монтирует инстанс | `team.ts:267-274`, `:331-346` |
| `agentId` | `AgentId` (durable identity) | **Durable MyWork-состояние, но не связанное с сессией.** Существует `AgentIdentity.id` (`team.ts` `IDENTITY_FIELDS:282`) и authority-домен `agent.session-ids` (владелец `mywork-db`) — то есть место для связи есть, сама связь не записана. Проверено: `git grep 'AgentIdentity' -- packages/controller/src` → **0 совпадений, exit 1** | `packages/contracts/src/authority.ts:118`, `team.ts:244-245`, `:281-294` |
| `pool` | `string` (имя пула, §14) | **Durable MyWork-состояние, выводимое через blueprint:** «Blueprint the attempt would run; its `pool` decides where the work is drawn from» (`SchedulerAgent.blueprint`, `contracts/scheduler.ts:272-273`). Платформенного источника нет | `contracts/scheduler.ts:267-274`; `team_agent` (`team-state-schema.ts:14-16`, `:49`) |
| `roleId` | `RoleId` | **Durable MyWork:** `identity.roleId` (`team.ts:284`) → `SchedulerAgent.role` (`contracts/scheduler.ts:270-271`). Платформа даёт только `agentPreset` (`dsh-session.ts:155`) — это имя композиции промпта/инструментов (§21.9, `agent-runtime.ts:52-64`), **не** RoleId; отображать preset→role — выдумывание | `team.ts:284`, `contracts/scheduler.ts:270-271`, `dsh-session.ts:152-156` |
| `workspaceId` | MyWork `WorkspaceId` | **Durable MyWork**, join по каноническому пути: платформа знает членство сессии в *своём* workspace (`Workspace.sessionIds`, `types.ts:91`) и его `path`, а `SchedulerWorkspaceState` держит `root` (путь, `contracts/scheduler.ts:359-360`). Платформенный `WorkspaceId` — **другой id-space** (uuid), подставлять его нельзя. Id обязан прийти из строки `team_workspace` (`team-state-schema.ts:45-46`) | `workspace/workspace/src/types.ts:12-16`, `:63-91`; `contracts/scheduler.ts:344-360` |
| `resource` | `ResourceState` (7 состояний, §15) | **Источника нет ни у платформы, ни у MyWork** — см. §4 | `contracts/scheduler.ts:42-67`, `:101-108`; архитектура §15 (`DSH-My-Work-Architecture-v0.1.md:779-810`) |

**Вывод по потребности:** три поля (`pool`, `roleId`, `workspaceId`) — durable MyWork-состояние, читаемое из уже
существующих таблиц `team_agent`/`team_workspace`; `agentId` — durable-состояние, которому не хватает **связи**;
`instanceId` — обязан минтить слайс; `resource` — **отсутствующий производитель** (отдельное решение).

---

## 3. Варианты привязки

### V1 (рекомендуемый) — durable-таблица привязки рядом с team-state

Новая таблица в `controller.sqlite` (например `runtime_binding`: `session_id UNIQUE NOT NULL`, `agent_id NOT NULL`,
`attempt_id`, `workspace_id NOT NULL`, `opened_at`, `closed_at`, `resource_state`), миграция через **аллокатор версий**
(`team-state-schema.ts:22-26`, `TEAM_STATE_ALLOCATION_KEY`, чтобы не появился второй литерал номера), запись — тем же
кодом, который запускает прогон (там, где MyWork зовёт `AgentRuntimePort.start/resume` или создаёт сессию), в одной
транзакции с записью попытки. Чтение — `read()` источника с проверкой живости `ctx.agents.get(sessionId)`.

| Сценарий | Поведение |
|---|---|
| **Перезапуск контроллера** | Строки переживают перезапуск; живость перечитывается у платформы. Инстанс, чья сессия жива, **остаётся** в наблюдении (в отличие от V3). Строка, чья сессия пропала, закрывается reconcile-проходом (§16.2 safety reconcile, архитектура `:857-863`) и перестаёт наблюдаться |
| **Несколько живых сессий одной идентичности** | Таблица допускает N строк на `agent_id`; наблюдение отдаёт N инстансов, каждый считается по своим §15-счетам (`countSchedulerOccupancy`, `core/scheduler.ts:209-235`); `pool`/`roleId` у всех — resolved blueprint идентичности, а не «одна роль на агента» |
| **Живая сессия без durable-идентичности** | Различаются два случая. (а) MyWork её не запускал → строки нет → **не инстанс, не ошибка**; счётчик таких сессий идёт в диагностику. (б) Строка привязки есть, а `team_agent` строки нет (identity отозвана/удалена) → **типизированный отказ**, тик не выполняется; подставлять `pool`/`role` запрещено |
| Trade-off | + единственный вариант, отвечающий на вопрос «кто жив сейчас» после перезапуска; + authority-домен уже назначен (`agent.session-ids`, `mywork-db`); − новая таблица + миграция + писатель (которого сегодня нет); − нужен reconcile закрытия (иначе мёртвые строки копятся) |

### V2 — атрибут в durable `AgentIdentity.sessionRefs`

| Сценарий | Поведение |
|---|---|
| **Перезапуск** | Переживает (durable), но сказать «кто жив» не может: `sessionRefs` — история использования (`team.ts:244-245`), а живой хендл на identity запрещён (`IDENTITY_RUNTIME_FIELDS:267-274`) |
| **Несколько живых сессий одной идентичности** | Технически видны, практически неразличимы: в списке окажутся и мёртвые сессии; попытка/инстанс не выводятся, значит `instanceId` и `resource` всё равно неоткуда взять |
| **Живая сессия без identity** | Записывать некуда → отказ того же класса, но причина неотличима от «привязка была и её удалили» |
| Trade-off | + ноль новых таблиц, домен `agent.session-ids` уже принадлежит `mywork-db`; − `team_agent.identity` — **документ, читаемый целиком** (`team-state-schema.ts:14-16`), поэтому запись на каждый запуск = перезапись документа + рост `identity.revision` (`team.ts:252-253`) и unbounded-рост списка; − не отвечает на главный вопрос слайса. Годится как **аудит-след** (кто какие сессии использовал), но не как источник планировщика |

### V3 — чисто in-memory реестр

| Сценарий | Поведение |
|---|---|
| **Перезапуск** | **Все привязки теряются.** Если сессии продолжают жить (реестр платформы их всё ещё перечисляет), наблюдение вернёт пусто при работающей работе → передопуск и риск двойного прогона. Это ровно тот false-zero, который проекция обязана не допускать (`scheduler-state.ts:8-12`) |
| **Несколько живых сессий одной идентичности** | Работает, пока жив процесс |
| **Живая сессия без identity** | Пишется тем же кодом, что знает identity → отсутствует в карте; но после краха нет никаких следов, что она была |
| Trade-off | + дёшево, нет миграций; − не durability, не authority. Допустим **только как read-through кэш перед V1**, никогда как источник истины |

### V4 (антипаттерн, назван явно) — проекция только из платформы

`ctx.agents.list()` × `ctx.workspaceRegistry.list()` даёт пары «живая сессия ↔ платформенный workspace». Достроить
`agentId`/`pool`/`roleId`/`resource` нечем: это и есть запрещённое PR #5 «guessed defaults or a platform-only
projection» (`runtime-review-automation-invariant.md:67-71`). Фиксируется как baseline «что делать нельзя» — и как
тест-негатив: реализация, возвращающая инстансы без строки привязки, должна падать.

### Сводка поведения

| | Перезапуск | N сессий на identity | Живая сессия без identity | Выдуманные поля |
|---|---|---|---|---|
| **V1** | переживает, живость перечитывается | N инстансов, каждый заряжен | не инстанс; противоречие → типизированный отказ | нет |
| **V2** | переживает, но «кто жив» неизвестно | видны, неразличимы | отказ без причины | нет, но полей не хватает |
| **V3** | **теряет** | работает до краха | нет следов после краха | нет |
| **V4** | — | — | — | **да, запрещено** |

---

## 4. Где живёт `ResourceState` (§15) и кто обязан его производить

**Нормативная база:** архитектура §15 «Что считается Active» (`.work/architecture/DSH-My-Work-Architecture-v0.1.md:779-810`)
перечисляет семь состояний и запрещает сводить всё к «agent running/idle» (`:781`); словарь и счётчики закреплены
`contracts/scheduler.ts:42-67`, `:101-108`. Распределение обязанности уже записано в ядре:

> «An admission reserves the activity the scheduler itself creates. A tick creates attempts, so it reserves an attempt
> slot per admission … It creates neither model calls nor tool runs: an attempt enters those phases later and on its own,
> so `maxConcurrentLlm` and `maxHeavyTools` are read as **observed saturation** — the tick adds no work to a resource
> already at its ceiling, and **the runtime that starts the activity enforces the ceiling itself (§18.2)**.»
> — `packages/core/src/scheduler.ts:22-29`; там же `:30` «Nothing here reads a port.»

**Производителя сегодня нет — по всем четырём возможным каналам:**

| Канал | Что даёт | Почему не источник §15 |
|---|---|---|
| Платформенный реестр агентов | `AgentStatus = 'idle' \| 'running'` (`runtime-types.ts:109`, событие `:280`) | Два значения вместо семи; `running` сливает model/tool/waiting, `idle` сливает idle/sleeping |
| Платформенное событие активности | `SessionActivity { kind }` для семейств `turn`/`job`/`subagent`/`schedule` (`workspace/types.ts:25-55`) | Диспатчится только как waterfall архивации (`workspace/index.ts:129-132`), опроса нет; семейства — не состояния §15 (нет `model-active`/`tool-active`/`waiting-*`) |
| Порт MyWork `AgentRuntimePort.status()` | `AgentRuntimeStatus { runId, sessionId, running: boolean }` (`agent-runtime.ts:123-137`) | Один boolean; в комментарии прямо: «the owner's answer about the session, read from the durable session roster» — то есть ответ, переживающий крах, но без фаз |
| Durable-состояние identity | `AgentIdentity.status: AgentInstanceState` (`team.ts:240-241`), активные = `waking`/`running`/`settling` (`:325-329`) | Даёт грубую фазу жизни инстанса, но не §15-состояние: `running` не говорит, model это или tool |

**Следствие — три подварианта, и это отдельное решение владельца:**

- **R-a (узкий):** слайс отдаёт только состояния, которые знает сам (`idle`, `sleeping`). **Опасно:** `idle` и
  `sleeping` не заряжают ничего (`RESOURCE_STATE_CHARGES`, `contracts/scheduler.ts:107-108`), поэтому работающий
  прогон будет посчитан как свободная ёмкость → передопуск. Отвергать.
- **R-b (полный, рекомендуемый):** слайс включает **производителя состояний** на границах, которые их создают:
  `model-active`/`tool-active` — драйвер прогона (§18.2, «runtime that starts the activity»); `review-waiting` — очередь
  ревью; `waiting-dependency` — TaskGraph; `waiting-external` — путь удержаний/ожиданий; `idle`/`sleeping` — жизненный
  цикл инстанса. Тогда каждое состояние имеет названного производителя и тест перехода. Цена: слайс сцепляется с
  карточкой драйвера прогона (которого сегодня нет).
- **R-c (закрыто):** `instances` остаётся неподключённым, планировщик остаётся unarmed; решение владельца
  фиксируется, слайс не начинается.
- **Инвариант, общий для всех трёх:** неизвестное состояние инстанса **никогда** не по умолчанию `idle`. Проверка типа
  этого не поймает (`requireResourceState`, `core/scheduler.ts:764-768`, отказывает только на незнакомой строке), а
  выбор `idle` производителем — это передопуск в одну строку. Поэтому отказ обязан быть в приёмке (§5, п.6).

---

## 5. Критерии приёмки слайса и тесты

### Критерии приёмки (готово когда)

1. Для каждого живого инстанса MyWork все шесть полей `SchedulerInstanceObservation` разрешены из **объявленных**
   источников; ни одно из `pool`/`roleId`/`workspaceId`/`resource` не синтезируется и не берётся из
   `agentPreset`/платформенного `WorkspaceId`.
2. Живая сессия без строки привязки **не** попадает в наблюдение; её количество доступно как диагностика (не как
   подставленный инстанс и не как ложный `[]`).
3. Противоречие durable-состоянию (строка привязки есть, `team_agent`/`team_workspace` строки нет) даёт
   **типизированный отказ**, и тик не выполняется против частичного наблюдения.
4. Источник не собран → `state-unavailable` (существующий код, `errors.ts:20`), как у соседних источников
   (`scheduler-sources.ts:46-52`); «пустая таблица» и «источник не собран» различимы (`[]` против отказа).
5. Перезапуск процесса при живом прогоне: наблюдение по-прежнему сообщает инстанс (durability-доказательство);
   после исчезновения сессии инстанс исчезает, а строка закрывается reconcile-проходом.
6. Каждое состояние `ResourceState`, которое может появиться, имеет названного производителя и тест перехода;
   неизвестное состояние → отказ, **никогда** не `idle` (негативный контроль обязателен).
7. Запись привязки проходит `assertWriteAuthority('agent.session-ids', 'mywork-db', meta)`
   (`packages/core/src/authority.ts:66-81`; строка матрицы — `packages/contracts/src/authority.ts:118`); новых владельцев
   не изобретено.
8. Миграция новой таблицы получает версию у аллокатора (`team-state-schema.ts:22-26`); литерал `version: N` не
   появляется (существующий гейт аллокатора остаётся зелёным).
9. `team_agent.identity.revision` не меняется от привязки сессии (регрессия против V2 как источника).
10. `missingSources()` (`scheduler-state.ts:109-113`) после подключения источника не содержит `instances`; арming
    планировщика остаётся **отдельным** решением и этим слайсом не выполняется.

### Тесты, которые надо будет написать (НЕ запускались в этой задаче)

| Файл | Что доказывает |
|---|---|
| `tests/scheduler-instances-source.test.mjs` | шесть полей из собранного store при живом агенте; `state-unavailable` при несобранном; `[]` при пустых таблицах (не то же самое) |
| `tests/instance-binding-durability.test.mjs` | запись привязки → закрыть/открыть store (имитация перезапуска) → инстанс всё ещё наблюдается, пока фейковый реестр отдаёт сессию; после исчезновения сессии — исчезает и строка закрывается |
| `tests/instance-unbound-session.test.mjs` | живая сессия без привязки не наблюдается; строка привязки без `team_agent` → типизированный отказ, тик не идёт |
| `tests/instance-resource-state.test.mjs` | переход каждого состояния от своего производителя; **негативный контроль**: производитель, вернувший неопределённое состояние, даёт отказ, а не `idle` (счётчик `llmSlot`/`poolSlot` не должен «освободиться») |
| `tests/instance-multi-session-identity.test.mjs` | две живые сессии одной identity → два наблюдения, оба заряжены (`countSchedulerOccupancy`), `pool`/`roleId` — из resolved blueprint |
| `tests/instance-authority.test.mjs` | запись привязки не-владельцем → `SECURITY_DENIED` по реальной строке матрицы |
| `tests/instance-migration.test.mjs` | версия миграции запрошена у аллокатора; литерал отвергнут существующим гейтом |
| `tests/scheduler-state-projection.test.mjs` (расширение) | `missingSources()` меняется с `['instances']` на `[]` только при подключённом источнике; частичный набор источников по-прежнему отказывает |

---

## 6. Открытые решения владельца (по одной строке)

1. **Вариант привязки:** V1 durable-таблица (рекомендую) / V2 `sessionRefs` / V3 in-memory — выбор определяет, будет ли планировщик знать о работающей работе после перезапуска.
2. **Кто и когда пишет привязку:** тот же код, что запускает прогон (рекомендую), или путь попытки/claim (`attempt.current`), которого сегодня нет ни одного писателя.
3. **Производитель `ResourceState`:** R-a узкий (отвергаю — передопуск) / R-b вместе с драйвером прогона (рекомендую) / R-c слайс не начинать, планировщик остаётся unarmed.
4. **Код типизированного отказа:** новый `instance-unbound` (или подобный) для противоречия durable-состоянию против переиспользования `state-unavailable` (расширение `CONTROLLER_RUNTIME_ERROR_CODES` — контрактное изменение).
5. **Семантика отозванной identity** (`status: 'revoked' | 'terminated'`, `team.ts:296-329`): живая сессия отозванной идентичности — отказ или наблюдаемый инстанс, заряжающий capacity.
6. **`agentPreset`:** разрешено ли использовать его как **диагностическую** подсказку (не как отображение в `RoleId`); рекомендую только диагностику и явный запрет маппинга.
7. **Сцепка слайсов:** допускается ли `instances` раньше драйвера прогона (тогда наблюдение честно пустое), или слайс идёт после него (тогда R-b возможен сразу).
8. **Арминг:** подтверждается ли, что этот слайс планировщик не армит (рекомендую — не армит; арминг отдельным решением после полного наблюдения).

---

## 7. Что осталось непроверенным

1. **Значения читались по типам и объявлениям, не исполнением**: живые `Agent`-объекты не инспектировались в
   работающем профиле (нет ни запуска DSH-плагина, ни `ctx.agents.list()` в рантайме), поэтому «объект несёт только
   `id`, но рантайм-грань добавляет `status`/`session`» — вывод из типов (`types.ts:14-18` + `runtime-types.ts:163-174`),
   а не из наблюдения объекта.
2. **Ни одного теста не запускалось**, ни `node --test`, ни conformance-наборы; критерии §5 не проверялись исполнением.
3. **Три файла текущего слайса — untracked и в работе у соседей** (`scheduler-sources.ts`, `team-state.ts`,
   `team-state-schema.ts`): их контракты (`TeamStateStore.workspaces()/agents()`, `TEAM_STATE_ALLOCATION_KEY`) прочитаны
   как снимок 2026-10-03 и могут измениться; `git grep` их не видит вовсе.
4. **Формы запросов `CreateAgentOptions`/`ResumeAgentOptions`** проверены по декларации в api-catalog платформы
   (`packages/extensions/tool-cordis/src/api-catalog.ts`), а не по исходнику — использованы только как указание, что
   платформа умеет создавать агента с явным `sessionId`/`cwd`/`agentPreset`.
5. **`SessionHeader` прочитан не полностью** (интерфейс обрезан на `isSeeded`): возможно, за пределами прочитанного
   есть поля, релевантные привязке; на выводы это не влияет, потому что MyWork-идентичности там нет по построению.
6. **Не проверено, существует ли где-либо в дереве второй писатель session-ссылок** (кроме будущего пути запуска):
   поиск вёлся по именам домена (`agent.session-ids`, `sessionRefs`), а не по всем местам записи в `controller.sqlite`.
7. **Не проверялась фактическая недоступность события активности для опроса**: вывод сделан из объявления события
   (`workspace/index.ts:118-148`) и отсутствия метода в `WorkspaceRegistry` (`:280`, `:290`), но реализация класса
   целиком (901 строка) не читалась.
