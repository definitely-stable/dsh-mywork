# T3 · Runtime Composition: authority → источники — состязательная проверка (falsify)

База: `HEAD 5e67f53` (`git rev-parse HEAD` → `5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4`).
Предмет: `.tmp/runtime-composition/FREEZE.md` (далее FREEZE). Режим: состязательный проверяющий, read-only по коду.
Дата наблюдений: 2026-10-03, Asia/Yekaterinburg.

> **Снимок дерева.** Пока шла проверка, писатели T1/T2 создали/правили файлы: `packages/controller/src/{app.ts,index.ts,team-state.ts,team-state-schema.ts,scheduler-sources.ts}`, `tests/{app-store,scheduler-state-projection,scheduler-sources,team-state}.test.mjs`, `.work/plan-v0.3/{01-MASTER-PLAN.md,README.md}` (`git status --porcelain`, команда N). Позже в тот же день Lead правил ещё и `.work/plan-v0.3/{20-STEPS-foundation.md,22-STEPS-surface.md,23-STEPS-quality.md}` и `scripts/smoke.mjs`; на счетчики раздела 5 это не повлияло (перемерено). Всё, что помечено **[in-flight]**, относится к незакоммиченному состоянию, а не к базе `5e67f53`; на базе этих файлов нет (команда H: `git grep 'team_workspace|team_agent|team-state' HEAD` → 0 совпадений, exit 1).

---

## 1. Вердикт

**ЧАСТИЧНО ОПРОВЕРГНУТО.** Раздел 4 фриза (а) верен наполовину: **читать** store и **маппить** его в проекцию в `packages/controller` — правильно (D07, F-63, D08), но **определять durable-схему домена Team/Workspace/Agent в composition-пакете фриз не вправе**: это первая в репозитории доменная таблица, объявленная вне пакета-владельца, D07 её не санкционирует (10-DECISIONS.md:738 — «решение не меняет ни владельца данных, ни границу с платформой»), а §8-матрица authority не описывает ни одного домена, который эти таблицы пишут. Раздел 4 (б) — **подтверждён** (чтение синхронное, каталога/провайдера не касается), с одной измеренной оговоркой: чтение идёт через `db.transaction` (`BEGIN IMMEDIATE`), потому что `MyWorkStore` не публикует read-only поверхности. `instances` — подтверждено как отдельный слайс (платформенные швы не дают durable-идентичность, и сегодня MyWork даже не умеет перечислять живых агентов). Факт-пробел плана подтверждён: в корпусе 20/21/22 нет шага на authoritative Team/Workspace/Agent state.

### Главные находки (5)

1. **Схема в composition-слое — отклонение от установленного правила владения.** Все существующие аллоцированные миграции определены пакетом-владельцем таблицы: `packages/storage/src/background-jobs.ts:55`, `packages/evidence/src/artifacts.ts:273`, `packages/execution/src/review-schema.ts:145`; контроллер только заказывает номера (`app.ts:142-154`, `myworkDatabaseMigrations` `app.ts:183-188`). План формулирует это как норму для новых таблиц: 21-STEPS-execution.md:242 (E-04 — `attempt_worktree` → `packages/execution/src/schema.ts`), :494 (E-19), :744 (E-33), :796 (E-36); 22-STEPS-surface.md:657-660 (B-12). На базе `5e67f53` в `packages/controller/src` ровно одна `CREATE TABLE` — бухгалтерия аллокатора `migration-allocator.ts:153` (`git grep -n 'CREATE TABLE' HEAD -- packages/controller/src` → 1 совпадение, `exit = 0`); [in-flight] их стало три (`team-state-schema.ts:97,111`).
2. **У нового durable-домена нет строки в §8-матрице authority и нет владельца.** `packages/contracts/src/authority.ts:2-3` — «Exactly one store owns each domain»; строки, покрывающие содержимое новых таблиц, — `registry.revisions` → `mywork-registry` (:128) и `agent.session-ids` → `mywork-db` (:118). Доменов «team roster», «объявление рабочей области», «harness policy», «pools/roles/limits/scheduling», «budget/ledgers» в матрице **нет вообще**. `mywork-registry` в исходниках встречается ровно дважды — оба раза в самой матрице (команда A: `contracts/src/authority.ts:28,128`); `registry.sqlite` открывается, но держит только книгу аллокатора (`app.ts:695-698`, `migration-allocator.ts:153`). Замораживая «контракты не меняются» (FREEZE:15), слайс создаёт authority, которую матрица не описывает, и молча — покрытия «таблица ↔ домен» ни один тест не проверяет.
3. **`instances` не выводится из швов не из-за отсутствия данных, а из-за отсутствия владельца наблюдения.** `ResourceState` (`contracts/scheduler.ts:42-110`) не производит никто: вне `contracts/src/scheduler.ts` и `core/src/scheduler.ts` — 0 строк (команда P); платформенный `Agent` — это `{ readonly id: SessionId }` (`C:\Reposit\deepseek-harness\deepseek-harness\packages\core\agent\src\types.ts:15-18`), а MyWork зеркалит из `ctx.agents` только `get(sessionId)` (`dsh-session.ts:72,238-242,743,786-789`) — перечисления живых агентов нет вовсе.
4. **Половина полей `SchedulerWorkspaceState` вообще не имеет источника-владельца** — не «хранилище не подключено», а «не решено, откуда брать»: `enabled`, `harnessPolicy`, `budget`, `ledgers` (последние — ещё и без производителя), плюс §14-четвёрка `pools/roles/limits/scheduling`, у которой есть тип и чистый резолвер (`core/src/config.ts:118`), но нет ни одного durable-слоя конфигурации. Фриз требует «строка не отдаётся, причина — в evidence T3» (FREEZE:95) — список ниже закрывает это требование.
5. **Чтение синхронное и чистое по каталогу/провайдеру — подтверждено кодом обеих сторон.** Контракт проекции допускает и sync, и promise (`scheduler-state.ts:51-54`), каталог обязан быть data-only (`:56-60`) и является им (`catalog-observation.ts:54-55,64-73`), каталог читается первым и синхронно (`:128-131`); [in-flight] store делает по одному SQL-стейтменту на чтение синхронно (`team-state.ts:177-185`) и отдаёт свежий замороженный снимок (`:184,194-199`). Оговорка: `MyWorkStore` не публикует read-only поверхности (`store.ts:41-61` — только `transaction()`), поэтому дефолтное чтение — `BEGIN IMMEDIATE` (`team-state.ts:98-107,125`; `sql.ts:157-167`, D08). Это идиома соседнего источника (`review-queue.ts:2308-2320` `liveReviews`), но не «просто чтение»: оно берёт writer-lock и бросит `transaction-conflict` внутри уже открытой транзакции (`store.ts:169-174`).

---

## 2. Таблица: поле → владелец-источник → существует сегодня?

Легенда колонки «сегодня»: **ДА** — durable-источник есть в дереве на `5e67f53`; **НЕТ** — источника нет (ни таблицы, ни документа); **ТИП** — контракт/чистая функция есть, хранилища нет.

### 2.1 `SchedulerWorkspaceState` (packages/contracts/src/scheduler.ts:344-375) — 11 полей

| # | Поле (строка) | Владелец-источник (по архитектуре/коду) | Сегодня | Что именно должно появиться |
|---|---|---|---|---|
| 1 | `workspaceId` (:346) | Декларация рабочей области MyWork. В §8-матрице домена «рабочая область» нет; `workspace.git-refs` (:119 → `mywork-db`) — это git-ссылки, не идентичность | **НЕТ** (платформенный `Workspace.id`, platform `workspace/src/types.ts:65`, существует, но MyWork его не читает: команда F — 0 совпадений `workspaceRegistry`; `WorkspaceId` MyWork — просто `string`, `contracts/ids.ts:54`) | Строка AUTHORITY_MATRIX для владельца объявлений + таблица деклараций с `workspace_id` PK; **либо** явное решение «идентичность платформенная» + записанный биндинг platform-id ↔ `WorkspaceId` |
| 2 | `enabled` (:348; §16.2) | Никто. Потребитель — фильтр `core/scheduler.ts:369`. Поля нет ни в `ResolvedWorkspaceConfig` (`config.ts:195-223`), ни в `Team` (`team.ts:390-405`), ни в платформенном `Workspace` (`types.ts:63-91`) | **НЕТ** | Поле декларации + **решение владельца**: где живёт флаг §16.2 — в конфигурации MyWork или в платформенном registry |
| 3 | `agentIds?` (:358; §6.1, §13) | Team roster: `Team.agentIds` (`team.ts:402`); потребитель — фильтр `core/scheduler.ts:501` («absent = ростера нет», контракт :349-357 — дефолт не нужен) | **ТИП** (`Team` описан, нигде не персистится: `ConfigLayerDocument`/`Team` вне contracts/core — 0 совпадений) | Durable-хранилище Team-документа; по матрице кандидат — `mywork-registry` (`registry.revisions`, authority.ts:128); резолвер, отдающий `agentIds` рабочей области |
| 4 | `root` (:360; §31) | Декларация рабочей области. Платформенный `ctx.workspaceRegistry` владеет durable-путём: `Workspace.path` (platform `workspace/src/types.ts:72`), `list()` синхронный (platform `workspace/src/index.ts:290`, комментарий :284-289 «performs no persistence reads») | **НЕТ в MyWork** (команда F: `workspaceRegistry` — 0 совпадений). Платформенный источник существует, но не связан и не читается | **Решение владельца**: (а) `root` из платформенного registry — тогда нужен биндинг и чтение на слое композиции; либо (б) собственный столбец декларации. [in-flight] `team-state-schema.ts:101` уже выбрал (б) как `NOT NULL` |
| 5 | `harnessPolicy` (:362; §31) | Политика §31, объявляемая для рабочей области. Тип — `contracts/security.ts:119`; носители `AuthorizationContext.harnessPolicy` (:260) и `AuthorizationDecision.harnessPolicy` (:294) — **per-operation** значения, а не durable-состояние; валидация — на каждой операции (`core/security.ts:463`) | **НЕТ** | Durable-строка политики рабочей области + решение, как она соотносится с `blueprint.permissions` и `HARNESS_POLICY_CEILING` (`security.ts:135`): сегодня потолок применяется к гранту, а не к рабочей области |
| 6 | `pools` (:364; §14) | Конфигурация: `PoolPolicies.pools` (`team.ts:377`) / оверлей `PoolPolicyOverlay.pools` (`config.ts:152`); резолвер `resolveWorkspaceConfig` (`core/src/config.ts:118`) | **ТИП** (durable-слоёв нет: `ConfigLayerDocument` вне contracts/core — 0 совпадений) | Durable-документы слоёв §6.3 (`platform-default…task`) + путь, отдающий `ResolvedWorkspaceConfig` в проекцию; владелец — решение (кандидат `mywork-registry`) |
| 7 | `roles` (:366; §14) | `PoolPolicies.roles` (`team.ts:379`) / `PoolPolicyOverlay.roles` (`config.ts:154`) | **ТИП** | То же, что `pools` |
| 8 | `limits?` (:368; §14) | `PoolPolicies.workspace` (`team.ts:381`) / `PoolPolicyOverlay.workspace` (`config.ts:156`) | **ТИП** | То же |
| 9 | `scheduling?` (:370; §16.4) | `PoolPolicyOverlay.workspaceScheduling` (`config.ts:163`), домен помечен global-only (`config.ts:119-125,157-163`) | **ТИП** | То же + решение о весах §16.4 (кто владеет глобальным доменом `pools`) |
| 10 | `budget` (:372; §30) | §30-лимиты области. Durable-источника нет; существует `DEFAULT_BUDGET_LIMITS` (`core/src/budget-defaults.ts:52`) — дефолт, который FREEZE:14 запрещает использовать как источник | **НЕТ** | Декларация §30-лимитов (workspace scope) + владелец; без неё строка не отдаётся (FREEZE:95) |
| 11 | `ledgers` (:374; §30, §53) | **Производителя нет.** Единственный леджер в коде — task-scope (`core/src/step-breaker.ts:76`); планировщик лишь сливает `workspace.ledgers` (`core/src/scheduler.ts:564-567`). `budget-meter.ts` считает charge на вызов и «holds no counter, no total» (:10) | **НЕТ** | Журнал потребления §30/§53 с writer'ом (накопление положительных дельт) + владелец |

### 2.2 `SchedulerAgent` (packages/contracts/src/scheduler.ts:267-274) — 3 поля

| # | Поле (строка) | Владелец-источник | Сегодня | Что именно должно появиться |
|---|---|---|---|---|
| 12 | `identity: AgentIdentity` (:269) | Durable «сотрудник» §13.4 (`team.ts:229-254`). В матрице домена identity нет; ближайшая строка — `agent.session-ids` → `mywork-db` (authority.ts:118), но это только ссылки на сессии | **ТИП** (чистые операции — `core/src/team.ts`; хранилища нет). Платформенный `Agent.id` — это **SessionId** (platform `core/agent/src/types.ts:15-18`), а MyWork прямо запрещает runtime-поля на identity (`IDENTITY_RUNTIME_FIELDS`, `team.ts:267-274`) | Durable-таблица identity + решение владельца (кандидат `mywork-registry`), включая семантику `status`/`workspaceOverlays`/`sessionRefs`/`revision` |
| 13 | `role: Role` (:271) | §8-матрица: `registry.revisions` → `mywork-registry` (`authority.ts:128`: «Role and blueprint revisions»); §35 | **ТИП** (ревизионные помощники есть; реестра нет). `registry.sqlite` открывается, но держит только `migration_allocations` (`app.ts:695-698`, `migration-allocator.ts:153`); `mywork-registry` в коде — 2 совпадения, оба в матрице (команда A) | Store реестра ревизий + путь публикации новой ревизии роли (§35) |
| 14 | `blueprint: AgentBlueprint` (:273) | То же, что `role`; `blueprint.pool` решает пул (контракт :272; потребители `core/src/scheduler.ts:467,636`) | **ТИП** | То же, что `role` |

**Итого без пропусков: 14 полей = 11 (§2.1) + 3 (§2.2).** Полностью обеспеченных durable-источником в MyWork сегодня — **ноль**. Разбивка: **ТИП без хранилища — 8** (`agentIds`, `pools`, `roles`, `limits`, `scheduling`, `identity`, `role`, `blueprint`); **источника нет вообще — 5** (`workspaceId` как MyWork-идентичность, `enabled`, `harnessPolicy`, `budget`, `ledgers`); **есть платформенный кандидат, но нет решения — 1** (`root`: platform `Workspace.path`). 8 + 5 + 1 = 14.

### 2.3 Сводка: чего нет и кто должен решить

- **§14-конфигурация** (`pools`, `roles`, `limits`, `scheduling`): контракт и резолвер есть (`contracts/config.ts`, `core/src/config.ts:118`), durable-слоя нет. Владелец домена `pools` объявлен global-only (`config.ts:119-125`), но store не назван.
- **§30-бюджет** (`budget`, `ledgers`): нет ни лимитов, ни журнала; `ledgers` — ещё и без производителя (не «нет источника», а «некому писать»).
- **`enabled`, `harnessPolicy`**: поля не описаны ни в одном контрактном документе конфигурации — это не «не подключено», это «не решено».
- **Team/roster**: `Team` (`team.ts:390-405`) — контракт без хранилища; кандидат по матрице — `mywork-registry`.
- **Agent/roster-identity**: `AgentIdentity`/`Role`/`AgentBlueprint` — три «ТИП» без реестра; `registry.sqlite` уже существует как файл и уже открывается (`app.ts:695`), но под другим содержимым.

---

## 3. Почему `instances` нельзя заполнить из платформенных швов

Требуемая форма — `SchedulerInstanceObservation` (`contracts/scheduler.ts:277-290`): `instanceId: AgentInstanceId`, `agentId: AgentId`, `pool: string`, `roleId: RoleId`, `workspaceId: WorkspaceId`, `resource: ResourceState`. Словарь ресурсов — `contracts/scheduler.ts:42-110` (`RESOURCE_STATE_CHARGES` :101); потребитель — `countSchedulerOccupancy` (`core/src/scheduler.ts:209-222`), который читает `instance.resource` (:222) и наполняет счётчики `activeAttempts`/`llmCalls`/`heavyTools`/`pools`/`roles`/`workspaces`.

**Что дают швы (точные ссылки).**

- `ctx.agents`: `Context`-аугментация `agents: AgentRegistry` — platform `packages/core/agent/src/index.ts:27-31`; `AgentRegistry.get(id)` — `:566`, `AgentRegistry.list(): Agent[]` — `:586`. Публичное значение `Agent` — `{ readonly id: SessionId }` (platform `core/agent/src/types.ts:15-18`); runtime-грань добавляет `options/session/inbox/status/ctx` (`core/agent/src/runtime-types.ts:163-174`) — это **живой handle**.
- `ctx.workspaceRegistry`: синхронный durable `list(): Workspace[]` — platform `packages/workspace/workspace/src/index.ts:290`; запись — `id/path/title/createdAt/updatedAt/sessionIds` (`workspace/src/types.ts:63-91`). Политики планировщика в ней нет (подтверждает и `evidence/runtime-review-automation-invariant.md:57-61`).

**Почему этого не хватает (5 причин, каждая — со ссылкой).**

1. **Идентичность.** Требуется durable `AgentId`, а `Agent.id` — `SessionId` (platform `types.ts:15-18`). Отображение «живая сессия → durable-идентичность» — ровно то, что запрещено выдумывать (`evidence/runtime-review-automation-invariant.md:62-71`), и ровно то, что ADR-004 держит вне durable-identity (`team.ts:256-274`: `instanceId`, `session`, `sessionId`, `runtime` — запрещённые поля identity).
2. **Pool и role.** Требуются `pool: string` и `roleId: RoleId`; платформенный `Agent` не несёт ни того, ни другого, а роль/пул живут в durable Team/реестре, которого нет (раздел 2).
3. **workspaceId.** Платформенный registry даёт platform `WorkspaceId`, а контракт требует MyWork `WorkspaceId` (`contracts/ids.ts:54`); биндинга между ними нет ни в коде, ни в матрице.
4. **`resource`.** `ResourceState` **не производит никто**: вне `contracts/src/scheduler.ts` и `core/src/scheduler.ts` — 0 строк (команда P, `P lines = 0`). Платформенный `AgentRuntimePort` (`contracts/agent-runtime.ts:223`) даёт `status(runId)` попытки, а не §15-состояние ресурса; семантика §15 прямо говорит, что план читает **наблюдаемую сатурацию** (`contracts/scheduler.ts:198-206`).
5. **Перечисления нет даже у MyWork.** MyWork читает `ctx.agents` через `DSH_AGENTS_SERVICE = 'agents'` (`dsh-session.ts:72,743`), но зеркалит **только** `get(sessionId)` (`dsh-session.ts:238-242`), и структурная проверка требует лишь `get` (`:786-789`). Даже если добавить `list()`, это даст живые сессии, а не учёт ресурсов: `countSchedulerOccupancy` нужно «instances that exist right now» (`core/src/scheduler.ts:206-222`) — наблюдение, которым никто не владеет.

**Что должно быть построено отдельным слайсом (без выдумывания ID карточек):**

- (а) durable-биндинг «инстанс ↔ durable-идентичность» (или запись инстанса, создаваемая при адмиссии), потому что `AgentInstanceId` — короткоживущий handle (`team.ts:331-346`);
- (б) MyWork-owned наблюдение живых инстансов, отдающее `ResourceState` + `pool`/`roleId`/`workspaceId`, с явным владельцем публикации (по §15 потолки `maxConcurrentLlm`/`maxHeavyTools` обеспечивает тот, кто стартует активность, — `contracts/scheduler.ts:198-206`);
- (в) решение, как это наблюдение сэмплируется **без** обращения к провайдеру/каталогу на чтении (условие проекции — `scheduler-state.ts:56-60`);
- (г) если источником живости остаётся платформа — зеркалирование `AgentRegistry.list()` в `dsh-session.ts` (сегодня его нет).

---

## 4. Проверка двух решений фриза

### 4.1 (а) Store и миграции в `packages/controller` — **подтверждено для чтения/маппинга, ОПРОВЕРГНУТО для определения схемы**

**Что подтверждается.**

- D07 выбрал вариант B — application service внутри `packages/controller` (`10-DECISIONS.md:721`), отдельный пакет `packages/application` отклонён (:694-698); F-63 кладёт в composition-слой **только аллокатор** (`20-STEPS-foundation.md:766`), и это исполнено (`packages/controller/src/migration-allocator.ts`).
- D08 кладёт на composition root **единый список и нумерацию** (`10-DECISIONS.md:798,809-812`), что исполнено (`app.ts:125-131,183-188`).
- Сама проекция планировщика — controller-owned (`scheduler-state.ts:1-20`), поэтому ридер поверх скомпонованных store'ов и маппер в шов законно живут рядом: FREEZE:30-67 этому не противоречит. Номер миграции действительно берётся у аллокатора, литерала нет (`[in-flight] team-state-schema.ts:22-26,127-139`; `app.ts:165-166`) — гейт FREEZE:27 осмыслен.

**Что опровергается: `createTeamStateMigration` определяется внутри `packages/controller` (FREEZE:19-28).**

1. **Правило владения схемой — в коде и в плане.** Каждая существующая аллоцированная миграция объявлена пакетом-владельцем таблицы: `packages/storage/src/background-jobs.ts:55` (`createBackgroundJobMigration`), `packages/evidence/src/artifacts.ts:273` (`createArtifactRetentionMigration`), `packages/execution/src/review-schema.ts:145` (`createReviewClaimMigration`). Контроллер их только импортирует и заказывает версии (`app.ts:40-90,142-154`). План для новых таблиц формулирует ту же норму явно: 21-STEPS-execution.md:242 «Modify `packages/execution/src/schema.ts` — добавить миграцию, версию которой выдаёт единый аллокатор (D08), рядом с `CLAIM_SAGA_MIGRATIONS:153`»; то же :494 (E-19 `review_claim`), :744 (E-33 provisioning), :796 (E-36 write-intent); 22-STEPS-surface.md:657-660 (B-12 — placement живёт в MyWork DB, номер у аллокатора). Обобщающая формулировка — 21-STEPS-execution.md:115.
2. **D07 не является мандатом.** `10-DECISIONS.md:738`: «Обоснование: решение не меняет ни владельца данных, ни границу с платформой». D07 выбирает **форму composition root**, а не владельца durable-домена. Ссылаться на D07 как на основание «схема живёт в controller» — категориальная ошибка.
3. **D08 даёт composition-слою список, а не схемы.** Последствия D08 (`10-DECISIONS.md:809-812`) называют `packages/storage/src/migrations.ts` и пять доменных списков; владение каждым schema-файлом остаётся у домена.
4. **§8-матрица не описывает новый домен, а контракты заморожены.** `contracts/authority.ts:2-3` — «Exactly one store owns each domain»; `AUTHORITY_MATRIX` содержит строки `registry.revisions` → `mywork-registry` (:128) и `agent.session-ids` → `mywork-db` (:118), но ни одной строки для team roster / объявления workspace / harnessPolicy / pools / roles / limits / scheduling / budget / ledgers (раздел 2). FREEZE:15 запрещает менять контракты, значит строку не добавить в этом слайсе, а `tests/authority.test.mjs:53` фиксирует список доменов **точно** (`assert.deepEqual` с транскрипцией) — то есть добавление строки позже станет видимым падением теста, а сегодняшний пропуск не видит ни один тест (покрытия «таблица ↔ домен» нет).

**Что вместо.**

- Схему и фабрику миграции объявляет **пакет-владелец**, названный решением владельца. Кандидат, который уже назван матрицей для ревизий роли/блюпринта, — `mywork-registry` (`authority.ts:128`), а файл `registry.sqlite` уже существует и уже открывается (`app.ts:695-698`), сегодня — под книгу аллокатора. Контроллер импортирует фабрику так же, как это делает с `createReviewClaimMigration` (`app.ts:53,149-153`).
- Если владелец решает, что controller — **временный** дом до появления `mywork-registry`, это должно быть записано как **явное решение с планом переезда**, а не выведено из D07; и тогда первое же изменение контрактов обязано добавить строку матрицы.
- Ридер (`team-state.ts`) и источники (`scheduler-sources.ts`) при любом из двух вариантов остаются в controller — это подтверждённая половина.

**Замечание к [in-flight] реализации.** Шов `TeamStateStoreOptions.executor` (`team-state.ts:96-107`) — следствие того, что `MyWorkStore` не публикует statement-поверхности (`store.ts:41-61`), а не обоснование владения схемой; сам файл `team-state-schema.ts` подписан как «where the controller keeps the teams it was told about» (`:2-4`) — то есть владение доменом уже заявлено де-факто и нигде не решено.

### 4.2 (б) Чтение синхронное и не ходит к каталогу/провайдеру — **ПОДТВЕРЖДЕНО** (с оговоркой)

**Условие проекции.** `SchedulerProjectionSource.read()` допускает `readonly T[] | Promise<readonly T[]>` (`scheduler-state.ts:51-54`), `readCollection` делает `await` (`:157`) — синхронность **не требуется**, но и не мешает. Настоящее условие — про каталог: `SchedulerCatalogObservationSource.read()` «must perform no adapter/provider I/O» (`scheduler-state.ts:56-60`), и каталог читается первым и синхронно, «so an unobserved catalog fails closed without launching a partial … observation» (`:128-131`). Реализация каталога условие соблюдает: `read()` возвращает только `current`, комментарий `:54-55` — «deliberately free of registry, catalog, provider and model calls» (`catalog-observation.ts:41-73`).

**Путь чтения источников.** [in-flight] `readTable` — один стейтмент на чтение, синхронно (`team-state.ts:177-185`); `workspaces()`/`agents()` синхронны по подписи (`team-state.ts:88-93`); источник `read()` тоже синхронный (`scheduler-sources.ts:44,81`). Ни каталога, ни провайдера, ни адаптера в пути нет; `instances` не подключён (`app.ts` [in-flight] комментарий; FREEZE:11).

**Свежесть снимка.** `deepFreeze(rows.map(...))` — новый массив и новые объекты на каждый вызов (`team-state.ts:184,194-199`), плюс проекция дополнительно клонирует и замораживает (`scheduler-state.ts:161,172-187`) — требование FREEZE:47 выполнено дважды.

**Оговорка (измеренная, не нарушение условия).** `MyWorkStore` публикует только `transaction()` (`store.ts:41-61`), поэтому дефолтная поверхность чтения — `db.transaction` (`team-state.ts:98-107,125`), то есть `BEGIN IMMEDIATE` (`storage/src/sql.ts:157-167`, цитируется D08). Это идиома соседнего источника, который фриз называет образцом: `ReviewQueue.liveReviews()` читает ровно так (`review-queue.ts:2308-2320`). Следствия, которые стоит знать: (1) «чтение» проекции берёт writer-lock; (2) внутри уже открытой транзакции оно бросит `transaction-conflict` (`store.ts:169-174`, `:187-192`). Отдельный follow-up — read-only поверхность в storage; блокером это не является и условия FREEZE:46 не нарушает.

---

## 5. Факт-пробел плана: шага «authoritative Team/Workspace/Agent state» нет

**Команды и наблюдения** (`Select-String` по корпусу, счетчики совпадений; перемерено после правок Lead'а в 20-/22-/23-файлах — счетчики не изменились, изменились только длины файлов: 20 — 1990→1994 строк, 22 — 1574→1578):

| Файл (строк) | `authoritative` | `Team state` | `workspace state` | `Workspace state` | `Agent state` | `team-state` | `durable-authority` | `roster` | `agentIds` | `authority` |
|---|---|---|---|---|---|---|---|---|---|---|
| `20-STEPS-foundation.md` (1990→1994) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 4 |
| `21-STEPS-execution.md` (1208) | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 4 | 0 | 13 |
| `22-STEPS-surface.md` (1574→1578) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 9 |

**Что означают эти совпадения (все — не про Team/Workspace/Agent authority):**

- `20-…`: `authority` — про доску как Host-леджер (строки 230, 250, 738, 749).
- `21-…`: `authoritative` — E-11 «Restart и late callback не создают вторую authoritative попытку» (:358, цель :376) — про попытки; `roster` — про `roster.ts` отчёта Agent Teams (:764) и §17.5; `authority` — §17.2 «Вторая authority — не создаём» (:1108-1115) и матрица `tests/authority.test.mjs` (:385, 788, 791).
- `22-…`: `authority` — про board placement/projection (:73, :397, :657, :1538).

**Единственный шаг, касающийся домена Team, — B-46 «Team Work, Roles и Settings (MW-036)»** (`22-STEPS-surface.md:1396-1409`). Он: (1) является UI-панелью (`packages/web/src/team/*`), (2) прямо пишет, что контракты «уже есть», а пробел — «**планирования UI**, не контрактов» (`:1402`), (3) предполагает существующий путь ревизий (`:1403`). Durable-власти, которую строит фриз, в корпусе **нет ни одного шага**.

**Фиксация как пробела, без выдумывания ID карточек.** Корпус уже знает механику закрытия таких дыр: F-63 появился как «дефект R-36» с преамбулой «правило было, а шага, который это создаёт, — не было» (`20-STEPS-foundation.md:754-756`), а карточка бралась «по резерву MW-056…MW-059» (`10-DECISIONS.md:735`). Резерв и номер — рычаг владельца, не проверяющего; здесь фиксируется только факт: слайс исполняет работу, шага на которую в корпусе 20/21/22 нет.

**Применимое правило корпуса.** `21-STEPS-execution.md:1099`: «Если шаг из §3–§16 начинает требовать что-то из этого списка — шаг останавливается и уходит на решение владельцу, а не „достраивается по месту“». Team-authority в списке §17.2 (четыре формы второй authority — :1108-1115) прямо не названа, то есть это не запрет, но принцип «сначала решение владельца» — именно то, что фриз обошёл, зафиксировав владение схемой как побочный эффект (раздел 4.1).

---

## 6. Что проверено, чем и что не проверено

**Проверено чтением (файл:строка в тексте выше):** `FREEZE.md`; `contracts/src/{scheduler,team,config,budget,security,authority,ids,agent-runtime}.ts`; `core/src/{scheduler,team,config,budget-defaults,authority,step-breaker,security}.ts`; `controller/src/{app,scheduler-state,review-scheduler-source,catalog-observation,budget-meter,dsh-session,team-state,team-state-schema,scheduler-sources}.ts`; `storage/src/{store,index,layout}.ts`; `execution/src/review-queue.ts`; `tests/boundaries.test.mjs`, `tests/authority.test.mjs`; `.work/plan-v0.3/{10-DECISIONS,20-STEPS-foundation,21-STEPS-execution,22-STEPS-surface}.md`; `.work/plan-v0.3/evidence/runtime-review-automation-invariant.md`; платформенные `packages/core/agent/src/{types,index,runtime-types}.ts` и `packages/workspace/workspace/src/{types,index}.ts` в checkout `C:\Reposit\deepseek-harness\deepseek-harness`.

**Команды (read-only) и наблюдения:**

| # | Команда | Наблюдение |
|---|---|---|
| A | `Select-String -Path packages\*\src\*.ts -Pattern 'mywork-registry'` | 2 совпадения, оба `packages\contracts\src\authority.ts:28,128` → реализации реестра нет |
| B | `Select-String -Path packages\controller\src\*.ts -Pattern 'CREATE TABLE'` | рабочее дерево: `migration-allocator.ts:153` (книга аллокатора) + [in-flight] `team-state-schema.ts:97,111` |
| B2 | `git grep -n 'CREATE TABLE' HEAD -- packages/controller/src` | на базе: ровно `migration-allocator.ts:153`, `exit = 0` → доменных таблиц в controller на `5e67f53` нет |
| C / H | `git grep -n 'team_workspace\|team_agent\|team-state' HEAD -- packages tests` | 0 совпадений, `exit = 1` → на базе `5e67f53` ничего из слайса нет |
| D | `Select-String -Path packages\controller\src\*.ts -Pattern 'node:sqlite'` | 0 совпадений → запрет boundary-теста (`tests/boundaries.test.mjs:698-706,789-809`) не нарушен |
| E | `Select-String -Path packages\controller\src\app.ts -Pattern 'openStore\('` | 2 совпадения (registry + controller) — как требует гейт F-29 |
| F | `git grep -n 'workspaceRegistry\|ctx\.agents\|AgentRegistry' HEAD -- packages tests scripts` | `workspaceRegistry` — 0; `ctx.agents` — 0; `AgentRegistry` — только зеркало `DshAgentRegistry` в `dsh-session.ts:239,265,747,787-788` и ре-экспорт `index.ts:178` |
| G | `git grep -c 'createReviewSchedulerSource' HEAD -- packages/controller/src/app.ts` | положительный контроль: 2 совпадения, `exit = 0` |
| K | `Select-String` по platform `core/agent/src/index.ts` | `get(id)` :566, `list()` :586 |
| N | `git status --porcelain` | 5 изменённых + 5 новых файлов писателей (см. снимок в шапке) |
| O | `Select-String -Path packages\core\src\scheduler.ts -Pattern 'agentIds\|enabled'` | `enabled` :369, `agentIds` :501, :731 |
| P | `git grep -n 'ResourceState' HEAD -- packages` минус `contracts/src/scheduler.ts`/`core/src/scheduler.ts` | **0 строк** → производителя `ResourceState` нет |

**Тесты не запускались** (запрещено задачей) — значит гейт слайса по-прежнему не закрыт, и это надо писать так же прямо, как требует FREEZE:105. Сборка/typecheck не запускались.

**Не проверено:**

- Прогонов `node --test` / `pnpm build|typecheck` нет; вывод «нарушает/не нарушает boundary-тест» — по чтению правил теста, а не по прогону.
- [in-flight] файлы писателей прочитаны выборочно (путь чтения `team-state.ts:86-200`, шов источника `scheduler-sources.ts`, DDL `team-state-schema.ts`, врезка в `app.ts`). Полный их разбор, дефекты реализации и согласованность тестов — не моя задача и здесь не заявлены.
- Платформенные якоря взяты из checkout `C:\Reposit\deepseek-harness\deepseek-harness`, а не из установленного в живом профиле `0.2.0-rc.2`; версия не сверялась.
- Живой профиль `C:\Users\Dmitry\.dsh` не читался и не трогался: наличие/отсутствие durable-таблиц в нём не проверено.
- `23-STEPS-quality.md` просмотрен только по вхождениям «Team» (3 совпадения, ни одного создающего authority) — целиком не читался.
- Семантика вложенных документов (`RoleContract`/`RoleStrategy`/`Blueprint`-ревизии, `FrozenRevisions` §35) проверена на **наличие** владельца-источника, а не на полноту правил персистентности.
- Влияние аллоцированного номера на `tests/app-store.test.mjs` и на пин `schemaVersion` (порядок v7+) не проверялось — это гейт писателей.
