# Шаг 2 «источник `instances` + производитель `ResourceState` + durable-привязка живой сессии к `AgentIdentity`»

- **База:** `main`, HEAD `5e67f53` + незакоммиченный слайс шага 1 (31 путь). Чекаут платформы
  `C:\Reposit\deepseek-harness\deepseek-harness` (DSH `0.2.0-rc.2`). **Дата:** 2026-10-03.
- **Исполнитель:** Lead (`lead`) как W3 + Agent Team: `binding-store` (W1), `instances-source` (W2),
  `tests-source` (W4a), `tests-durability` (W4b), `tests-state-auth` (W4c), `tests-projection` (W4d).
- **Дизайн-основание:** `.work/plan-v0.3/evidence/runtime-composition-instances.md` (§5 — 10 критериев приёмки,
  8 тест-файлов; §6 — 8 решений владельца).
- **Статус:** `READY_FOR_REVIEW` (режим execute). Коммитов нет, push нет.

---

## 1. Проверка зависимости (что уже принято до этого шага)

| Условие | Доказательство |
|---|---|
| durable-authority `team_workspace`/`team_agent` подключены, источники `workspaces`/`agents` собраны | `packages/controller/src/scheduler-sources.ts` (шаг 1), `packages/controller/src/team-state.ts` |
| `missingSources()` до этого шага = `['instances']` | `packages/controller/src/app.ts` (прежний текст `:456-465`, теперь переписан) |
| R-56 закрыт: у `MyWorkStore` есть lock-free `read` | `packages/storage/src/store.ts`, `tests/storage/read-surface.test.mjs` |
| Слайс шага 1 прошёл независимое ревью | `.work/plan-v0.3/evidence/runtime-composition-slice-review.md` — `PASS WITH FINDINGS`, постскриптум: полный прогон **1092/1092** |
| Планировщик не вооружён, адмиссия не подключена | `packages/controller/src/app.ts`: `createScheduler` создаётся, `scheduler.start()` не вызывается; регрессия — `tests/scheduler-state-projection.test.mjs:423+` (`snapshot().running === false`) |

Шаг 2 **не** реализует вооружение планировщика и **не** подключает адмиссию — это шаги 3 и 4.

## 2. Восемь решений владельца (получены одним батч-вопросом 2026-10-03, все — рекомендованный вариант)

| № | Решение | Реализовано |
|---|---|---|
| 1 | **V1** — durable-таблица привязки рядом с team-state | `runtime_binding` в `controller.sqlite`, аллоцированная миграция `instance-binding` |
| 2 | Писатель — **API стора для будущего драйвера прогона** | `InstanceBindingStore.bind/transition/close/reconcile`; вызов из драйвера — карточка драйвера |
| 3 | **R-b** — полный производитель `ResourceState` | `RESOURCE_STATE_PRODUCERS`: все 7 состояний ↔ 5 названных границ; чужой производитель → отказ |
| 4 | Новый код отказа **`instance-unbound`** | `packages/controller/src/errors.ts` (+ в `CONTROLLER_RUNTIME_ERROR_CODES`) |
| 5 | Отозванная identity → **наблюдаемый инстанс, заряжающий capacity** | тест `scheduler-instances-source.test.mjs`: «a live session of a revoked identity is an observed instance that still charges capacity» |
| 6 | `agentPreset` — **только диагностика, маппинг в `RoleId` запрещён** | `scheduler-sources.ts` не читает `blueprint.preset` вовсе; тест «a blueprint preset is never substituted for the identity role» |
| 7 | **`instances` раньше драйвера прогона** | источник подключён; наблюдение по пустым таблицам честно `[]` |
| 8 | **Планировщик не вооружается** | арминг отсутствует, регрессия на `running === false` |

## 3. Что сделано

### 3.1. Durable-привязка (W1)

- `packages/controller/src/instance-binding-schema.ts` (новый) — фабрика аллоцированной миграции
  `createInstanceBindingMigration(version)`, таблица `runtime_binding` (`STRICT`):

  | Колонка | Смысл |
  |---|---|
  | `session_id TEXT NOT NULL PRIMARY KEY` | одна живая сессия = одна привязка |
  | `instance_id TEXT NOT NULL UNIQUE` | `instanceIdOf(sessionId)` = `mywork-instance-<session>` (детерминирован, переживает перезапуск) |
  | `agent_id`, `workspace_id` | durable MyWork-идентификаторы (не платформенные) |
  | `attempt_id TEXT` (nullable) | попытка, если заявлена |
  | `resource_state TEXT NOT NULL CHECK (…)` | список состояний **выведен из `RESOURCE_STATES`** контракта, литералом не написан |
  | `resource_producer TEXT NOT NULL` | какая граница произвела состояние |
  | `opened_at INTEGER NOT NULL`, `closed_at INTEGER` | из инъецированного `ClockPort` |

- `packages/controller/src/instance-binding.ts` (новый) — `InstanceBindingStore`:
  `bind` / `transition` / `close` / `reconcile` + `openBindings()` / `bindingOf()` / `allBindings()`.
  Каждая запись начинается с `assertWriteAuthority('agent.session-ids', 'mywork-db', meta)` (реальная строка
  матрицы `packages/contracts/src/authority.ts:118`) и при отказе возвращает `Result` как есть, **ничего не записав**.
  Чтение — `MyWorkStore.read` (lock-free, R-56), запись — `MyWorkStore.transaction` (проверка и запись — одна единица).
  Нечитаемая строка → `ControllerRuntimeError('instance-unbound')` с `details {source, table, sessionId, field, reason}`,
  никогда не пропуск и никогда не `idle`.

### 3.2. Источник `instances` (W2)

- `packages/controller/src/agent-liveness.ts` (новый) — `AgentLivenessPort`:
  `isLive(sessionId)`, `liveSessions()`; реестр без `list()` отвечает `undefined` (**неизвестно ≠ 0**), запись без
  строкового `id` → `TypeError` (молча недосчитать живых нельзя).
- `packages/controller/src/scheduler-sources.ts` (дописан `createInstanceSchedulerSource`):
  шесть полей `SchedulerInstanceObservation` берутся только из объявленных источников —
  `instanceId` из привязки, `pool` из `blueprint.pool`, `roleId` из `identity.roleId`, `workspaceId` из строки привязки,
  `resource` из строки; `agentPreset` не читается.
  Порядок обхода: мёртвая сессия → `stale` (уходит в диагностику, декларации не проверяются); живая без
  `team_agent`/`team_workspace` строки → `instance-unbound` (`agent-not-declared` / `workspace-not-declared`),
  частичное наблюдение не отдаётся. Несобранный резолвер → `state-unavailable` с
  `details.reason` ∈ `binding-store-not-composed | team-state-not-composed | liveness-not-composed`.
  `read()` **ничего не пишет**; `diagnostics()` = `{live, stale, unboundLiveSessions}`.

### 3.3. Композиция (W3, Lead)

- `packages/controller/src/dsh-session.ts`: `DshAgentRegistry` получил необязательный `list?()`, `isAgentRegistry`
  принимает `list` только как функцию; новый `resolveDshAgentLiveness(ctx)` — без сервиса `agents` возвращает
  `undefined` (не порт, считающий всех мёртвыми).
- `packages/controller/src/app.ts`: `ALLOCATED_MIGRATIONS` += `instance-binding` (после `team-state`);
  `MyWorkApplicationOptions` += `agentLiveness?`; `MyWorkApplication` += `instances`, `instanceBindings`;
  стор привязок создаётся в `openController` и сбрасывается в `clearComposition()`.
- `packages/controller/src/index.ts`: `resolveDshAgentLiveness(ctx)` передаётся в приложение; barrel экспортирует
  новый публичный surface (проверено по собранному `lib/index.js`).
- **Вариант подключения источника — B** (уточнение §7 контракта, принято по ходу): источник собирается **только
  если есть чем проверять живость**; в развёртывании без платформенного реестра `missingSources()` продолжает
  называть `instances`. Обоснование: `missingSources()` — диагностика полноты наблюдения, и источник, который в
  этом развёртывании не может ответить никогда, обязан называться отсутствующим, а не «собранным, но всегда
  отказывающим». Прогон в DSH-ряду передаёт реестр, поэтому там `missingSources() === []` (критерий 10).

## 4. Изменённые и новые файлы

| Файл | Характер | Владелец |
|---|---|---|
| `packages/controller/src/instance-binding-schema.ts` | новый | W1 |
| `packages/controller/src/instance-binding.ts` | новый | W1 |
| `packages/controller/src/agent-liveness.ts` | новый | W2 |
| `packages/controller/src/scheduler-sources.ts` | дописан `createInstanceSchedulerSource` | W2 |
| `packages/controller/src/errors.ts` | + код `instance-unbound` | Lead |
| `packages/controller/src/dsh-session.ts` | `list?()`, `resolveDshAgentLiveness` | Lead (W3) |
| `packages/controller/src/app.ts` | миграция, стор, источник, поверхность | Lead (W3) |
| `packages/controller/src/index.ts` | barrel + передача порта живости | Lead (W3) |
| `scripts/smoke.mjs` | ожидание пятой аллоцированной миграции | Lead |
| `tests/app-store.test.mjs` | то же + `runtime_binding` существует после `start()` | Lead |
| `tests/scheduler-state-projection.test.mjs` | расширен (10 тестов) | W4d |
| 7 новых тест-файлов (см. §6) | новые | W4a/W4b/W4c |

`packages/contracts/**` этим шагом **не менялся вовсе** (`git status --short -- packages/contracts` → 0 строк).
`packages/storage/**` в дереве изменён, но **шагом 1** (R-56: `MyWorkStore.read`, `SqlReader`) — шаг 2 в эти файлы
не писал и читает их как есть (`git diff --stat -- packages/storage` = 3 файла, +70/−9, тот же набор, что в
замороженном наборе ревью шага 1).
Живой профиль `C:\Users\Dmitry\.dsh` не трогался.

## 4bis. Ревизии: R1 (под ревью) и R2 (финальная), SHA256 16 hex

**R1 — замороженный набор под независимое ревью**, объявлен 17:29 2026-10-03; ревьюер сверил его 18/18 SHA256 в
начале и в конце и вынес вердикт по нему.

**R2 — финальная ревизия**: R1 плюс правки по находкам ревью. От R1 отличаются **ровно два файла**,
оба — `scheduler-sources.ts` (F3 + N2, только докстроки, код байт-в-байт) и `tests/instance-migration.test.mjs`
(F1, добавлен один тест); остальные 16 файлов R1 не менялись. Вот их хеши в R2:

| Файл | R2 SHA256 | R2 mtime | R1 SHA256 |
|---|---|---|---|
| `packages/controller/src/instance-binding-schema.ts` | `C29CD195F564E25F` | 16:59:04 | тот же |
| `packages/controller/src/instance-binding.ts` | `2805C003A56DB8A2` | 16:59:50 | тот же |
| `packages/controller/src/agent-liveness.ts` | `752B6FC004B92408` | 17:00:22 | тот же |
| `packages/controller/src/scheduler-sources.ts` | `03E9621742FB5DBA` | 17:59:02 | `9AE4CEA579CE1FE7` |
| `packages/controller/src/errors.ts` | `D87131D872AFAE7C` | 16:53:21 | тот же |
| `packages/controller/src/dsh-session.ts` | `F3C190AE9E3B22A8` | 17:00:48 | тот же |
| `packages/controller/src/app.ts` | `30F0265D7B1BCAA7` | 17:03:05 | тот же |
| `packages/controller/src/index.ts` | `122DD7314D1DB45E` | 17:02:38 | тот же |
| `scripts/smoke.mjs` | `7C7C3285C578828C` | 17:06:12 | тот же |
| `tests/app-store.test.mjs` | `6EACF5F4D9AEBD60` | 17:19:50 | тот же |
| `tests/scheduler-state-projection.test.mjs` | `04A49F74F02C6DB3` | 17:09:22 | тот же |
| `tests/scheduler-instances-source.test.mjs` | `ABE4EC5A20856E07` | 17:00:25 | тот же |
| `tests/instance-multi-session-identity.test.mjs` | `AE4B354128F46E04` | 17:01:05 | тот же |
| `tests/instance-binding-durability.test.mjs` | `E5AA57CACFB6823D` | 17:02:30 | тот же |
| `tests/instance-unbound-session.test.mjs` | `A0E6F69F8D5C8A37` | 17:00:14 | тот же |
| `tests/instance-resource-state.test.mjs` | `AFB8E9A4BF6F18EE` | 17:08:19 | тот же |
| `tests/instance-authority.test.mjs` | `9FA67D2C0EAF0BC4` | 17:02:35 | тот же |
| `tests/instance-migration.test.mjs` | `FC7031ABC4F85E97` | 17:50:38 | `14C88411432BCCEF` |

§5, §6 и §10 относятся к **R2**; вердикт ревью — к **R1**, а F1/F3 проверены отдельным дельта-проходом на
копии R2 (см. §10). Документы плана (`.work/plan-v0.3/{01-MASTER-PLAN.md,README.md}`) и этот отчёт правятся
после ревью и в набор R1/R2 не входят.

## 5. Гейты: команды и exit codes

| Команда | Exit | Наблюдение |
|---|---|---|
| `corepack pnpm -r run typecheck` | **0** | все пакеты, включая `controller` |
| `corepack pnpm -r run build` | **0** | `packages/controller/lib/index.js` **684.32 kB** |
| `node scripts/smoke.mjs` | **0** | `smoke: all steps passed`, 14 шагов, изолированный `.tmp/smoke-home`; схема несёт 5 аллоцированных миграций |
| `node scripts/run-tests.mjs "tests/**/*.test.mjs"` | **0** | **R2 (финальная):** `tests 1139 / pass 1139 / fail 0 / cancelled 0 / skipped 0 / todo 0`, `duration_ms 487644` (лог `.tmp/step2-gate-tests-final2.log`). **R1 (под ревью):** тот же ноль при `tests 1138 / pass 1138`. До слайса было 1092/1092 |
| `node scripts/check-plan-citations.mjs --dsh-checkout …` | **0** | `PASS (scope=full)`, версия платформы `0.2.0-rc.2`, коммит `639ed0153` — прогнан и после правок документов плана |
| `node --test --test-isolation=none tests/app-store.test.mjs` | 0 | 3/3 |

## 6. Тесты слайса (все 8 файлов из дизайна §5 написаны и прогнаны)

| Файл | tests | pass | fail | exit |
|---|---|---|---|---|
| `tests/scheduler-instances-source.test.mjs` | 13 | 13 | 0 | 0 |
| `tests/instance-multi-session-identity.test.mjs` | 4 | 4 | 0 | 0 |
| `tests/instance-binding-durability.test.mjs` | 3 | 3 | 0 | 0 |
| `tests/instance-unbound-session.test.mjs` | 6 | 6 | 0 | 0 |
| `tests/instance-resource-state.test.mjs` | 6 | 6 | 0 | 0 |
| `tests/instance-authority.test.mjs` | 4 | 4 | 0 | 0 |
| `tests/instance-migration.test.mjs` | **7** | 7 | 0 | 0 |
| `tests/scheduler-state-projection.test.mjs` (расширение) | 10 | 10 | 0 | 0 |
| **итого** | **53** | **53** | **0** | — |

Из них **новых** тестов слайса — **47**: 43 в семи новых файлах плюс 4 добавленных в существующий
`scheduler-state-projection.test.mjs` (было 6). Полный набор вырос 1092 → **1139** (`§5`).

Имя добавленного по находке ревью F1 теста: «an already-deployed database gains the table by migration instead
of being rebuilt» (апгрейд уже развёрнутой БД: base + 4 аллоцированных → тот же путь, полный список; журнал
растёт ровно на одну строку, префикс журнала байт-идентичен, таблица `STRICT`, колонки = `INSTANCE_BINDING_FIELDS`,
таблица пуста). Различающая сила проверена двумя мутациями файла теста автором (миграция убрана из списка →
exit 1 ровно на новом тесте; пред-апгрейдная БД открыта полным списком → exit 1) и независимо ревьюером на
своей копии (`.tmp/step2-review/mut/`), файл восстановлен по MD5.

Мутационная проверка чувствительности (в зоне исполнителя теста, файл восстановлен и хеш сверен):
`tests/instance-resource-state.test.mjs` — подмена владельца состояния в литеральной таблице → **6/6 падают**;
удаление одного состояния из таблицы → exit 1, 4 fail / 2 pass. Исходный MD5 восстановлен, повторный прогон 6/6.

## 7. Критерии приёмки дизайна §5 — по одному

| № | Критерий | Доказательство |
|---|---|---|
| 1 | шесть полей из объявленных источников; `pool`/`roleId`/`workspaceId`/`resource` не синтезируются | W4a: «every field of an observation is resolved from the binding row and its declared identity»; W4d: «a composed instance source carries its whole observation into the scheduler state» |
| 2 | живая сессия без привязки не наблюдается, её количество — диагностика | W4a: «a live session MyWork never bound is a count, never an instance»; W4b: тот же сценарий + различение `[]` и отказа в одном тесте |
| 3 | противоречие durable-состоянию → типизированный отказ, тик не идёт | W4b: `agent-not-declared` / `workspace-not-declared`, отказ приходит и из `read()`, и из `projection.read()` |
| 4 | источник не собран → `state-unavailable`; `[]` и отказ различимы | W4a: «each resolver that is not composed fails closed and names itself» + «an empty durable state is an empty observation, not a missing source» |
| 5 | перезапуск при живом прогоне: инстанс наблюдается; после исчезновения сессии исчезает, строка закрывается reconcile-проходом | W4b: закрытие и повторное открытие store по тому же пути; `reconcile({liveSessions: []})` закрывает строку с `closedAt` из инжектированных часов |
| 6 | каждое состояние имеет названного производителя и тест перехода; неизвестное → отказ, **никогда** не `idle` | W4c: 7 состояний через `bind` и `transition`, сетка 7×5 чужих производителей (28 отказов), неизвестное состояние отвергнуто под всеми 5 производителями; занятость §15 не освобождается при отказе |
| 7 | запись проходит `assertWriteAuthority('agent.session-ids', 'mywork-db', meta)` | W4c: владелец пишет, 4 реальных не-владельца получают `SECURITY_DENIED` и не пишут ничего; `test/instance-authority` |
| 8 | версия миграции у аллокатора, литерала `version: N` нет | W4c: журнал называет `instance-binding` на выданной версии; два разных порядка аллокации дают разные номера; `/\bversion\s*:\s*\d/` в исходнике схемы — 0 совпадений |
| 9 | `team_agent.identity.revision` не меняется от привязки | W4a: «binding a session does not rewrite the durable identity it runs as (criterion 9)» |
| 10 | `missingSources()` после подключения источника не содержит `instances` | W4d: в развёртывании с реестром `missingSources() === []` и `reconcile()` доводит тик; без реестра по-прежнему `['instances']` (вариант B, §3.3) |

## 8. Ограничения и что осталось непроверенным (честно)

1. **Драйвер прогона не существует**, поэтому `bind()` в продакшне пока никто не вызывает: путь «MyWork
   запустил сессию → строка появилась» покрыт тестами через публичный API стора, но не через реальный запуск
   агента. Это следствие решения владельца №2 и №7, а не пробел реализации.
2. **`reconcile()` не подключён к таймеру**: safety-reconcile §16.2 — часть вооружения планировщика (шаг 3).
   Сейчас мёртвые строки не закрываются автоматически; чтение их и так не наблюдает, а `diagnostics().stale`
   их называет.
3. **`agentPreset` как диагностика (решение владельца №6) не реализован**: он не читается вовсе. Слайс
   запрещает маппинг; диагностическая подсказка потребовала бы расширения грани `DshAgent`, что не входило в
   объём.
4. **Реальный `ctx.agents.list()` не проверялся**: порт и источник проверены на двойниках реестра; живой профиль
   не монтировался (запрет владельца).
5. **`details.field` нечитаемой строки** проверяется как непустая строка — точное имя колонки контрактом не
   зафиксировано.
6. **Опция `authority` у стора** существует, чтобы отказ `SECURITY_DENIED` был достижим в тесте; продакшн её не
   передаёт.
7. Полный прогон тестов и независимое ревью — см. §5 и отдельный файл ревью.

## 9. Процесс

Один writer на файл (карта — `.tmp/step2/INTERFACE.md` §1); `packages/contracts/**`, `packages/storage/**`,
`tests/lib/**`, леджер доски и живой профиль не менялись; коммитов и push нет. Замороженный контракт слайса —
`.tmp/step2/INTERFACE.md` (не входит в поставку, `.tmp` gitignored). **Три** уточнения контракта по ходу внесены
Lead'ом с обоснованием, все видны в коде и в этом отчёте:

1. `AgentLivenessSource.get(id): unknown` (§5) — порт никогда не читает возвращённое значение, и только эта форма
   делает платформенный `DshAgentRegistry` структурно присваиваемым без cast (`DshAgent = { session: { id } }`).
2. **Вариант B** подключения источника (§7, §3.3 отчёта) — источник собирается только при наличии порта живости.
3. `DshAgentRegistry.list?(): readonly DshLiveAgent[]` (§7) — объявлен новый публичный `DshLiveAgent`
   (`dsh-session.ts:248-265`), потому что публичная грань платформы — `Agent { readonly id }`, а не
   `{ session: { id } }`; буквальное `list?(): readonly DshAgent[]` обещало бы чужую форму.

---

## 10. Независимое ревью и правки по находкам

Ревьюер — отдельный агент `instances-reviewer` (не автор ни одного проверяемого файла), режим review, read-only,
файл — `.work/plan-v0.3/evidence/runtime-composition-instances-review.md`.

**Вердикт: `PASS WITH FINDINGS`** — 10 критериев §5 подтверждены **по исходнику** (не через тест-набор, который их
заявляет), вакуумных тестов не найдено, несущие числа отчёта воспроизведены независимо: `smoke` exit 0 (14 шагов),
per-file counts совпали до единицы, полный прогон `1138/1138 exit 0`, `typecheck` 0, `check-plan-citations`
`PASS (scope=full)`. Неподвижность замороженного набора проверена 18/18 SHA256 **в начале и в конце**; границы
процесса подтверждены (`packages/contracts/**` и `tests/lib/**` не тронуты, леджер доски и `*.json` в окне слайса
не менялись, в живом профиле нет `dsh-mywork`, коммитов/stash нет, HEAD `5e67f53`). Находок BLOCKER/MAJOR нет:
**2 MINOR + 1 NIT**.

| Находка | Severity | Что сделано |
|---|---|---|
| F1 — нет теста на фактический апгрейд уже развёрнутой БД (все сценарии открывают `controller.sqlite` сразу с полным набором миграций) | MINOR | **исправлено**: добавлен тест в `tests/instance-migration.test.mjs` (см. §6); 7/7, мутации доказывают различающую силу |
| F2 — отчёт §9 недосчитывал уточнения контракта (их три, не два) | MINOR | **исправлено** в §9 отчёта: третье уточнение — `DshAgentRegistry.list?(): readonly DshLiveAgent[]` с новым публичным `DshLiveAgent` |
| F3 — `InstanceSchedulerSource.diagnostics()` документирован как «то же чтение», а делает отдельное | NIT | **исправлено**: docstring переписан (отдельное чтение, зачем не мемоизируется, как читать пару согласованно) |
| N1 (второй проход) — книжность отчёта не обновлена той же правкой (устаревшие хеши §4bis, `6` вместо `7`, `1138` вместо `1139`) | MINOR | **исправлено** в этом файле: §4bis/§4ter несут хеши финальной ревизии, §5/§6 обновлены |
| N2 (второй проход) — «one statement» в докстроке занижало цену второго чтения | NIT | **исправлено**: докстрока говорит «a few lock-free statements» и перечисляет, какие именно |

**Проверка правок (дельта-проход, тот же ревьюер, узкий охват): `FIXES VERIFIED`** — все три правки закрывают свои
находки и не внесли дефектов; новый тест проверен по исходнику на невакуумность (два `assert.ok` на `find`,
`deepEqual` четырёх имён, байт-идентичный префикс журнала `slice(0,-1)` против захваченного) и двумя
независимыми мутациями; `scheduler-sources.ts` после правки F3 отличался от замороженного текста **только**
докстрокой (построчное сравнение: код байт-в-байт).

**Что ревью не покрывает (названо честно):** правки N1/N2 внесены **после** дельта-прохода и его вердиктом не
покрыты; `pnpm -r run build` ревьюер не перезапускал (вместо этого проверил размер/свежесть бандла и наличие
runtime-имён в нём); `duration_ms` полного прогона не воспроизведён как величина (у ревьюера 514015 при
идентичных counts); чувствительность заморожённых тест-файлов мутациями ревьюер не проверял (правка
замороженного файла вышла бы за read-only мандат) — это делали авторы тестов в своих файлах; end-to-end в живом
DSH-ряду не проверялся (профиль не монтировался).

---

*Lead, режим execute. Статус — `READY_FOR_REVIEW`; приёмка принадлежит владельцу.*
