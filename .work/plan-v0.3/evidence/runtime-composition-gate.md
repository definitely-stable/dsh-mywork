# Шаг 8 «Честные правки конвейера + сквозной гейт этапа 4» — дизайн-проход

- **Роль файла:** дизайн шага (вход `FREEZE-gate.md`). Не отчёт исполнения и не приёмка.
- **База:** `main` `cd4013b11c37addfdf19746424f5bdbc9df06dab` (checkpoint шага 7); `git status --porcelain` пуст на момент проверки; `git stash create` → пусто (дерево чистое).
- **Счётчик:** `node scripts/run-counter.mjs status` → прогон 3 за сутки, 6 за этап; этапный потолок не объявлен; дневного нет (R-60).
- **Решения владельца:** 0.1 срез `cd4013b`; 0.2 правка `packages/contracts/**` под `R-76` разрешена, вариант «поле в `TaskGraphPort.transition`» запрещён; 0.3 `E-52` входит; 0.4 `R-70` входит; 0.5 `MW-071` заводится и `ledger-sync --strict` подключается к `check`/CI. Вне шага: `R-55`, `E-48`/`R-66`, `R-69`, `R-71`, `R-62`, `R-64`, `R-67`, `R-75`. Коммит — отдельное решение владельца.
- **Метод:** 5 read-only скаутов (S-A…S-E), каждый — по якорям; ни один не запускал тесты, сборку, git-мутации и модельные вызовы. Якоря мастер-плана — §16 (реестр), §17 (бюджет и порядок чтения), §4 этап 4 (`:200`), §3 принцип 4 (`:135`).

---

## 1. Что установлено (и не переоткрывается)

### 1.1 `R-76` — привязка попытки не пишется в граф

| Факт | Якорь |
|---|---|
| Инвариант: `assigned`/`executing` **требуют** привязки; терминальные и все прочие состояния её **запрещают** | `packages/core/src/task.ts:135-164`, списки `contracts/src/task.ts:66,72` |
| Порядок проверок: инварианты **входящей** задачи раньше чтения привязки из команды | `core/src/task.ts:263` (`assertTaskInvariants`) против `:275` (`resolveAttemptBinding`) |
| Команда порта привязки не несёт | `contracts/src/taskgraph.ts:179-197`; сам переход — `:374` |
| Единственный путь в `assigned` в чистой машине — `admitAttempt`, и он кладёт привязку | `core/src/task.ts:229-234` |
| Сага проецирует задачу в `assigned` **без** привязки (только `expectedAssignee`) | `execution/src/service.ts:782-788`; двойник — `:1233-1239` |
| Реализаций порта — 1 production (`beads`, статусы только) + форвардящий `Proxy`; тест-дублей `transition` — **36**, привязку из команды не читает ни один | `beads-adapter/src/adapter.ts:584`; `controller/src/app.ts:988`; `toTask` `beads-adapter/src/adapter.ts:327-339` |
| Фикстура приёмки шага 7 сама синтезирует привязку из `meta.operationId` | `tests/integration-production.test.mjs:440-445`; докблок-признание `:377-383`, негативный контроль `:1061-1086` |
| Реальный id попытки **детерминирован** от операции | `execution/src/service.ts:512-513` (`id: attempt-${intent.operationId}`) |
| У `@dsh-mywork` **нет чтения metadata через порт** — это записанный факт, а не догадка | `core/src/plan.ts:940-944`; `planner/src/service.ts:635` |

**Отвергнутые формы (названы, чтобы не переоткрывать):**

1. *Поле привязки в `TaskGraphPort.transition`* — запрещено решением владельца 0.2; F5 шага 7 доказал неработоспособность: инвариант входящей задачи (`:263`) отказывает **до** чтения команды (`:275`), поэтому поле не помогает, пока привязка не лежит в durable-состоянии, которое вернул `graph.get`.
2. *Адаптер выводит id сам* (`attempt-<meta.operationId>`) — детерминированно совпал бы, но это ровно то, чего требует приёмка №1 «граф, который **не** пишет `activeAttemptId` сам», и это жёсткая связка адаптера с форматом id ядра.
3. *Привязку читает сага из своего стора (без правки порта)* — «последняя попытка задачи» как правило вывода; S-A: смещает авторитет привязки с графа на execution-store, то есть смена семантики → второе решение владельца. **Стоп-условие 1 шага; см. §8.**
4. *`mutatePlan` + `setMetadata`* — не выражает привязку: порт не имеет чтения metadata (см. таблицу выше), `toTask` её не читает.

### 1.2 `R-73` — голова попытки не фиксируется, гейты пинятся к базе

| Факт | Якорь |
|---|---|
| `prepare` создаёт дерево на `baseSha` и регистрирует 6 полей **без** `headSha` | `worktree-adapter/src/adapter.ts:287-291`, `:317-326`; тип `contracts/src/worktree.ts:143-158` |
| Пин = `registration.headSha ?? registration.baseSha` | `execution/src/worker.ts:387-396` (`:395`) |
| Пин уходит в `gates.run` | `execution/src/worker.ts:781`, `:789` |
| `GATE_HEAD_MOVED`: сравнение наблюдаемой головы с пином | `gate-runner/src/port.ts:229-234`, `:249`, `:257`; `policy.ts:581-587`, `headIsPinned` `:636-643` |
| Без инжектированного reader **чтения головы нет вовсе** — вердикты штампуются пином | `gate-runner/src/port.ts:230` |
| `settleAttemptWorktree` — «единственный писатель головы», в проде **не вызывается** | `execution/src/worktree-store.ts:13-14`, `:158-173`; вызовы только `tests/worktree-binding.test.mjs:326,332` |
| `approveReview` читает **реальную** голову через `GitPort` и требует равенства claim'у | `execution/src/review-queue.ts:2000-2004`, `:2052-2063`; `head_sha` claim'а из evidence `:1673-1691` |
| Попытка **без** коммита: дерево на базе ⇒ голова == база == пин; зелено и в admission, и в approve | `adapter.ts:288`; фикстура `tests/gates-worker-composition.test.mjs:186-188` |
| Шов reader'а существует и монтируется только при явной опции | `gate-runner/src/runner.ts:428-451`; `controller/src/app.ts:500-514`, `:1778` |

### 1.3 `R-74` — ссылки на артефакты недостижимы снаружи

| Факт | Якорь |
|---|---|
| Воркер производит ref'ы: `context-snapshot` + `gate-result[]` + `worker-report`; `runtimeRefs` всегда пуст | `execution/src/worker.ts:698-707`, `:801`, `:545-555`, `:1018`, `:1028`; `controller/src/attempt-run.ts:121,227` |
| `kind='diff'` не пишет **никто**; `GitPort` отдаёт только хеш диффа, не байты | `contracts/src/artifact.ts:31-33,69-70`; `contracts/src/git.ts:96-110` |
| `AttemptLaunchRecord` ссылок не несёт | `controller/src/attempt-launch.ts:112-127`; сборка `:566-589` берёт только outcome/sessionId/reason |
| `ReviewSettleRequest` не имеет места под refs | `controller/src/review-launch.ts:178-187`; вызов — `app.ts:1395-1403` |
| Допуск ревью требует `diff`/`workerReport`/`contextSnapshot` + гейты | `execution/src/review-queue.ts:313-326`, `assembleEvidence` `:1169-1208` |
| `readArtifactRef` проверяет **только форму**, ни существования, ни хеша | `execution/src/review-queue.ts:753-765` |
| Durable-чтение по `(kind, attempt_id)` **есть прецедент** | `execution/src/gates-admission.ts:184-194` |
| Шов `ReviewEvidencePort` объявлен, продакшн-реализаций нет; единственная — тестовая, и она **фабрикует байты diff** | `review-launch.ts:221-228`; `app.ts:536`, `:1811-1820`; `tests/integration-production.test.mjs:734-792` (`:760-769`) |

### 1.4 `R-70` — у ревизии `workflow` нет источника

| Факт | Якорь |
|---|---|
| Порт ищет **числовой счётчик** `FrozenRevisions['workflow']` | `controller/src/attempt-context.ts:228`, `:346-349` |
| Набор `frozen` приходит от `frozenRevisionsOf`: `role.contractRevision`, `role.strategyRevision`, `blueprint.revision` — `workflow` не кладёт никто | `attempt-launch.ts:257-264`, `:544`; `execution/src/worker.ts:137,193,690` |
| Квартитет обязателен: `task`, `role`, `blueprint`, `workflow` — все `Revision` | `contracts/src/context.ts:651-666`, закрытый список `:669-677`; валидация `core/src/context.ts:1280-1312` |
| `missing:['workflow']` рождает **порт**, затем попытка сеттлится `failed` | `attempt-context.ts:229-248`; `execution/src/worker.ts:991-996`, `:628-640` |
| Ни таблицы, ни пакета с ревизией workflow нет; производитель отложен карточкой | `contracts/src/workflow.ts:9-10` |
| **Есть настоящий источник:** ревизия применённого слоя конфигурации `'workflow'` | `contracts/src/config.ts:36-58` (слой `'workflow'` — часть канонической цепочки §6.3); `core/src/config.ts:118-167`, `:534-539` (`layerRevisions`), `:155` (`configRevision`) |
| `ResolvedWorkspaceConfig` несёт `layerRevisions: Partial<Record<ConfigLayer, Revision>>` и `workflowId` | `core/src/config.ts:152-165` |

### 1.5 `E-52` — `#prompt` всегда шлёт `queue`; теста нет

| Факт | Якорь |
|---|---|
| Платформенный вызов **уже принимает** `mode: 'queue' \| 'steer'` | `controller/src/dsh-session.ts:213-221` |
| Адаптер жёстко шлёт `'queue'` и минтит **новый** `requestId` на каждый вызов | `controller/src/dsh-session.ts:722-738` (`:729` — `mode`, `:727` — `mint()`) |
| Идемпотентность по `requestId` — **платформенная**: повтор возвращает `{accepted:true}` без второй доставки | DSH `packages/api/session-controller/src/commands.ts:330` (`hasPromptRequest`), `:602-612` |
| Платформа сама знает статус хода и отказывает `steer` вне открытого хода | DSH `packages/api/session-controller/src/commands.ts:477-478` → `session/steer-unavailable`; тип отказа `types.ts:224` |
| Наблюдаемый статус **уже читается** адаптером из ростера | `controller/src/dsh-session.ts:586-603` (`found.running`); тот же приём у шага 6 — `controller/src/attempt-run.ts` (R-71) |
| Живой агент несёт `session` и `status`; публичная половина — только `id` | `controller/src/dsh-session.ts:240-251` |
| Единственный вызов `#prompt` — из `start()` | `controller/src/dsh-session.ts:546` |

### 1.6 `R-77` — у скомпонованного пути нет входа у развёртывания

| Факт | Якорь |
|---|---|
| `reviewPath`/`integration` — снимки (`composed` живой getter, `missing`, `entries()`/`stats()` над in-memory ring на 64), не durable | `app.ts:777`, `:782`, литерал `:1627-1648` |
| Глаголы у приложения **есть**, но другие: `start`/`stop`/`trackWork`/`resumeAdmission` | `app.ts:796-802` |
| `ReviewLaunch.rule` и `IntegrationComposition.integrate`/`finalize` существуют, но продакшн-вызова через приложение не имеют | шаг 7, `evidence/runtime-composition-integration-slice.md`; `R-77` (`01-MASTER-PLAN.md:588`) |
| Мёртвые док-ссылки на несуществующий `MyWorkApplicationSurface` | `app.ts:521`, `:534` (не гейтится) |

### 1.7 Гейты и пины (канон шага)

| Что | Точная команда / место |
|---|---|
| typecheck | `corepack pnpm -r run typecheck` (`package.json:14`) |
| build | `corepack pnpm -r run build` (`:13`) |
| smoke | `node scripts/smoke.mjs` (`:15`) |
| полный набор | `node scripts/run-tests.mjs "tests/**/*.test.mjs"` (`:16`; внутри `--test-isolation=none`) |
| **`boundaries` — не скрипт**: это `tests/boundaries.test.mjs` внутри полного набора | S-B; отдельного `pnpm run boundaries` не существует |
| цитаты плана | `node scripts/check-plan-citations.mjs` (`:18`) |
| канон целиком | `pnpm run check` (`:17`) |
| порядок обязателен: тесты читают `lib/`, поэтому **build до test** | `tests/lib/fixtures.mjs:61` |
| пины числа аллокаций (сейчас 7) | `scripts/smoke.mjs:184`, `:187-190`; `tests/app-store.test.mjs:92,94,100-108`; `tests/instance-migration.test.mjs:348-361` |
| пины инвентаря продюсеров (9 записей, 5 продюсеров) | `tests/scheduler-events.test.mjs:163,175-178,190-199,229-257,266-310,338-373` |
| замороженные списки, правимые только осознанно | `TASK_GRAPH_CAPABILITIES` `contracts/src/taskgraph.ts:65-76` (сверяется с манифестом beads `tests/beads-adapter.test.mjs:212,221,1000`); `SCHEDULER_EVENT_TYPES` `contracts/src/scheduler.ts:119-150`; `PORT_CONTRACTS` `taskgraph/v1` `adapter-sdk/src/port-contract.ts:27-47`, пин `tests/adapters.test.mjs:171-178` |
| `bd` локально **есть** (`bd version 1.3.1`); CI пинит 1.3.0 | замер: `Get-Command bd` → `C:\Users\Dmitry\AppData\Roaming\npm\bd.ps1` |

---

## 2. Замороженные решения

**D1 — `R-76`: привязку пишет проекция саги через **новую аддитивную операцию порта**.**

`TaskGraphPort` получает **необязательный** метод:

```ts
/** Record which attempt owns a task, without moving it. */
bindAttempt?(command: TaskAttemptBindingCommand): Promise<Task>

export interface TaskAttemptBindingCommand {
  readonly id: TaskId
  readonly attemptId: AttemptId
  readonly meta: OperationMeta
}
```

Почему так, а не иначе:
- **не** поле в `transition` (запрещено 0.2 и не работает);
- **не** `mutatePlan`/metadata (порт не читает metadata — `core/src/plan.ts:940-944`);
- необязательные методы — **идиома самого порта** (`events?`, `heartbeat?`, `reclaim?` — `taskgraph.ts:389,394,399`), поэтому `PORT_CONTRACTS = 'taskgraph/v1'` не двигается, а `TASK_GRAPH_CAPABILITIES` (закрытый набор) не расширяется: наличие операции проверяется `typeof port.bindAttempt === 'function'`;
- семантика `transition` **не меняется** — F5 остаётся верным, и это названо в ADR-035.

**D2 — писатель ровно один: проекция §9.** *Пред-проверка Lead'а (снимает самое дорогое допущение до фальсификации):* `meta.operationId === intent.operationId` в обеих точках — `execution/src/service.ts:605-606` (основная) и `:1133-1134` (recovery), поэтому `attempt.id = attempt-${meta.operationId}` (`:513`) **совпадает** с тем id, который позже предъявит `review-launch.ts:509`; расхождения «кто какой id назвал» не существует. `execution/src/service.ts` после успешного перехода в `assigned` вызывает `bindAttempt` с тем самым `attempt.id`, который создала в этой же саге (`:641-683`); двойник в recovery-ветке (`:1233-1239`) — с `sagaAttempt.id` (`:1157`). Если порт операции не имеет — проекция **не притворяется**: она записывает именованный `projectionDegraded` (тем же механизмом, что уже есть для отказа графа, `:800-815`) с причиной `binding-unsupported`, и попытка дальше падает **типизированным** `TASK_CONFLICT` ровно как сегодня. Тихая деградация запрещена.

**D3 — `beads-adapter` реализует обе половины** (правка write-scope, названа в §6). Хранилище — metadata (`bd update --set-metadata`), чтение — из `row.metadata` (поле уже разбирается: `adapter.ts:142`; capability `metadata-set` уже объявлена: `:95`; писатель по ключам уже есть: `:1017-1047`). Половина проверяема локально: `bd` 1.3.1 в PATH. **Первый шаг слота W-BIND — проба round-trip `bd show --json` под `.tmp/runtime-composition/bind-probe/`.** Если metadata не возвращается — слот **останавливается и докладывает**; тогда `R-76` закрывается только для графов, реализующих операцию, и покрытие beads записывается отдельным дефектом (заготовка — §7).

**D4 — `core/src/task.ts` не меняется.** Чистая машина уже принимает `assigned` с привязкой и уже отказывает в свопе (`:343-350`); отказ приходил не из неё, а из отсутствия durable-привязки. Это утверждение проверяется тестом: `transitionTask` на задаче `assigned` **с** привязкой и командой с той же привязкой даёт `ok`. Инвентарь `activeAttemptId` — 11 вхождений на весь `packages/**`; новых не появляется, кроме ADR и тестов.

**D5 — `R-73`: воркер пинит голову, прочитанную **в момент гейтов**, и оседает её при завершении попытки.** (Буквально «честная правка» самого `R-73`.) Голова читается инжектированным reader'ом непосредственно перед `gates.run`; **этот же SHA** уходит в пин гейтов и в `settleAttemptWorktree` при завершении попытки (`worktree-store.ts:158-173`), поэтому durable-запись, вердикты и claim ревью говорят об одной голове. `settled_at` пишется **при завершении**, а не до гейтов, — различение crash-окон (`worktree-store.ts:8-14`) сохраняется, новая колонка и миграция **не нужны**. Без инжектированного reader'а поведение прежнее (пин = durable-регистрация), и эта половина называется в отчёте. Попытка **без** коммита остаётся зелёной (прочитанная голова == база).

**D6 — `R-74`: пакет доказательств собирается из ссылок, произведённых прогоном.** Ссылки идут от того, кто их произвёл (воркер → `report.artifactRefs`), durable-записью запуска (`AttemptLaunchRecord`) и запросом на сеттлмент (`ReviewSettleRequest`) до шва `ReviewEvidencePort`. Композиция **не** реконструирует их из durable-состояния и **не** фабрикует байты: если ссылок нет — типизированный отказ, а не выдуманный пакет. `diff` остаётся честной границей: писателя `kind='diff'` в дереве нет, `GitPort` отдаёт только хеш, поэтому свидетель **обязан** либо предъявить записанный diff, либо отказать (тестовая фикстура шага 7, фабрикующая байты, — не продакшн-форма).

**D7 — `R-70`: источник ревизии `workflow` назван и он настоящий** — ревизия **применённого слоя конфигурации `'workflow'`** (`core/src/config.ts:118-167`, `:534-539`; слой `'workflow'` — канон §6.3, `contracts/src/config.ts:36-58`). Порт `attempt-context.ts` берёт её из собственного шва (резолвер конфигурации рабочего пространства), а не выдумывает: числовой счётчик слоя — это `Revision` по типу, значение воспроизводимо из документов слоёв. Честная граница называется в отчёте: это **не** ревизия движка workflow (движка нет, `contracts/src/workflow.ts:9-10`), и триггер замены — появление движка. Если резолвер недоступен в композиции, слот **останавливается и докладывает**: выдуманный номер запрещён.

**D8 — `E-52`: режим доставки по наблюдаемому статусу; идемпотентность — платформенная.**
- `#prompt` читает наблюдаемый статус хода (ростер, как в `status()`, `dsh-session.ts:586-603`): открытый ход → `steer`, завершённый → `queue`; прочитать не удалось (сессии нет / ростер недоступен) → **типизированный отказ `TURN_STATE_UNKNOWN`**, доставки нет.
- `requestId` становится **стабильным** для доставки (выводится из идентичности прогона), иначе платформенная идемпотентность (`commands.ts:330`) недостижима: сегодня `mint()` даёт новый id на каждый вызов. Дублирующий вызов получает `{accepted:true}` без второй доставки.
- Гонка «читали `running`, платформа ответила `session/steer-unavailable`» (`commands.ts:477-478`) **не** переигрывается молча как `queue`: это типизированный отказ с названной причиной (вторая доставка — двойная работа, а не «починка»).
- **`AgentRuntimePort` не расширяется** (§17.4, ровно пять операций): статус живёт внутри адаптера.

**D9 — `R-77`: глаголы аддитивны, снимки остаются.** `MyWorkApplication.reviewPath` получает `rule`, `.integration` — `integrate`/`finalize`; каждый делегирует в скомпонованную подсистему, а при её отсутствии возвращает **типизированный отказ** по образцу уже существующих отказов этого файла (`composed`/`missing`). Ни один существующий снимок не меняет форму. Сквозной сценарий вызывает **приложение**, а не собирает фабрики сам.

**D10 — `MW-071` (слот W-DOC) выполняется без генератора.** `.tmp/gen-cards.mjs` не прогоняется (`.work/README.md:28`). Правки `tasks.json`/`MW-071.md`/`INDEX.md` — вручную и согласованно; производный `INDEX.md` — через существующий `scripts/ledger-index.mjs`, а не рукописью. `ledger-sync --strict` подключается к `check`/CI **с явным охватом**: у скрипта сегодня нет леджера доски вне машины владельца (`ledger-sync.mjs:229-233` → exit 2), поэтому буквальное подключение дало бы красный CI вместо гейта — тот же класс, что `R-54`. Охват обязан быть назван в строке PASS (по образцу `check-plan-citations.mjs`).

---

## 3. Слоты и write-scope (один писатель на файл)

| Слот | Содержание | Файлы (единственный писатель) | Тест |
|---|---|---|---|
| **W-BIND** (`R-76` + ADR-035) | операция `bindAttempt` в порту; писатель в проекции §9; половина beads; ADR-035 | `packages/contracts/src/taskgraph.ts`, `packages/execution/src/service.ts`, `packages/beads-adapter/src/adapter.ts`, `adr/ADR-035-attempt-binding.md` | `tests/attempt-binding.test.mjs` (новый), `tests/integration-production.test.mjs` (переписать негативный контроль `:1061-1086` и фикстуру `:377-445`), `tests/beads-adapter.test.mjs` (аддитивно) |
| **W-HEAD** (`R-73`) | пин головы в момент гейтов; оседание головы при завершении попытки | `packages/execution/src/worker.ts`, `packages/execution/src/worktree-store.ts`, `packages/worktree-adapter/src/adapter.ts` (только если нужно) | `tests/attempt-head-pin.test.mjs` (новый) |
| **W-EVID** (`R-74`) | ссылки прогона доходят до свидетеля | `packages/controller/src/attempt-launch.ts`, `packages/controller/src/review-launch.ts`, `packages/execution/src/schema.ts` — **только если миграция неизбежна, и только аллокатором** | `tests/review-evidence-witness.test.mjs` (новый) |
| **W-CTX** (`R-70`) | названный источник ревизии `workflow` | `packages/controller/src/attempt-context.ts` | `tests/attempt-context-port.test.mjs` (расширить) |
| **W-DELIVERY** (`E-52`) | наблюдаемый статус хода, выбор `steer`/`queue`, `TURN_STATE_UNKNOWN`, стабильный `requestId` | `packages/controller/src/dsh-session.ts` | `tests/runtime-delivery.test.mjs` (новый) |
| **W-DOC** (`MW-071` + `D19`) | карточка, производный `INDEX.md` с `lastSyncedRevision`, reconciliation-тест, `ledger-sync --strict` с охватом в `check`/CI, `reconciliation-<дата>.md` | `.work/tasks/MW-071.md`, `.work/tasks/tasks.json`, `.work/tasks/INDEX.md`, `package.json`, `.github/workflows/ci.yml`, `scripts/ledger-sync.mjs`, `scripts/ledger-index.mjs` (только если нужно) | `tests/ledger-sync.test.mjs` (расширить) + `reconciliation-<дата>.md` |
| **Lead** (`R-77` + сборка + сквозной гейт) | глаголы `rule`/`integrate`/`finalize`, проводка, баррели, инвентарь продюсеров, пины, сквозной сценарий | `packages/controller/src/app.ts`, `packages/controller/src/index.ts`, `packages/controller/src/scheduler-events.ts`, `scripts/smoke.mjs`, `tests/stage4-gate.test.mjs`, `tests/scheduler-events.test.mjs` | он же |

Правила:
- **`tests/lib/**` не трогает никто, кроме Lead'а** (сквозной сценарий). Остальные слоты объявляют фейки локально.
- `packages/contracts/**` — **только W-BIND** и только по D1 (решение владельца 0.2). Никакой другой слот его не касается.
- `packages/controller/src/{app.ts,index.ts}` — только Lead; слоты **не** правят баррель и **не** монтируют себя. Каждый слот объявляет, что именно Lead обязан смонтировать (список — в FREEZE).
- `pnpm-lock.yaml` — только Lead и только если меняется граф зависимостей (по D1/D3 он не меняется).
- `.work/**` вне `tasks/` — только Lead (план, реестр, evidence), кроме `reconciliation-<дата>.md` слота W-DOC.

---

## 4. Контейнмент: что сдвигается из замороженного шагами 3–7

| Замороженное | Сдвиг | Почему и кто |
|---|---|---|
| `TaskGraphPort` (`taskgraph/v1`) | **аддитивно**: необязательный `bindAttempt?`; `transition` не меняется | D1, слот W-BIND |
| `TASK_GRAPH_CAPABILITIES` | **не двигается** (набор закрыт и сверяется с манифестом beads) | D1 |
| Capacity-гейт инвентаря продюсеров (9 записей) | **не двигается**, если Lead не добавляет событий | D9 (глаголы — методы, не события) |
| Пины числа аллокаций (7) | **не двигаются**, если миграция не нужна: D5 обходится существующей таблицей, D6 — существующим durable-полем | D5, D6 |
| `app.reviewPath`/`app.integration` (снимки шага 7) | **аддитивно**: `rule`/`integrate`/`finalize`; поля снимков не меняются | D9 |
| `ReviewEvidencePort` (шов шага 7) | **аддитивно**: запрос несёт ссылки прогона | D6 |
| `ReviewSettleRequest` (шаг 7) | **аддитивно**: место под ссылки и идентичность доставки | D6 |
| «`head-reader` в строке не монтируется» (решение B шага 7) | **пересматривается после** `R-73`: монтаж становится возможен, но **остаётся опциональным**; в сквозном сценарии reader монтируется явно | D5 |
| `#prompt` → всегда `queue` | **меняется осознанно**: выбор по наблюдаемому статусу | D8 (решение владельца 0.3) |
| `AttemptContextPort` (`missing:['workflow']`) | **меняется осознанно**: названный источник | D7 (решение владельца 0.4) |
| `scheduler-events.ts` (инвентарь) | **не двигается** | D9 |

---

## 5. Сквозной гейт (что именно запускается одним прогоном)

`tests/stage4-gate.test.mjs` — один прогон на тестовом репозитории, реальная композиция (`MyWorkApplication`), **фейковые сессии, тумблер `attemptRuntime` = `'off'`**, `$DSH_HOME` под `.tmp`, ни одного модельного вызова. Плечи:

1. карточка создана → `ready`;
2. admission доводит её до `assigned` **с** привязкой (несогласованная фикстура графа: `transition` не пишет привязку, `bindAttempt` пишет только полученное);
3. попытка в отдельном worktree, сессия-фейк делает **коммит**; голова читается и пинится;
4. детерминированные гейты — вердикты о **той самой** голове, без ложного `GATE_HEAD_MOVED`;
5. `awaiting-review` через продакшн-путь шага 7;
6. review: независимость → **reject** (findings/checkpoint переданы, новая попытка на **той же** identity и том же worktree, `retry-budget-exhausted` наблюдается) → approve;
7. интеграция: `integrate` → `landing` → `finalize` → `done`, ровно через **поверхность приложения** (D9);
8. плечи шага 5: застрявшая попытка эскалируется; прерванный resident controller восстанавливается по lease/epoch;
9. evidence: журнал графа, `review_claim`, артефакты (`context-snapshot`, `worker-report`, `gate-result[]`), запись `done`.

---

## 6. Что шаг НЕ доказывает (назвать в отчёте)

1. **Живого рантайма нет:** тумблер `attemptRuntime` = `'off'`, сессии — фейки. Ни одной модельной сессии шаг не запускает; живой прогон — отдельный платный слайс по отдельному решению.
2. **`beads`-половина `R-76` ограничена metadata round-trip** (D3); если проба не пройдёт — покрытие beads называется незакрытым.
3. **`workflow`-ревизия — ревизия слоя конфигурации, не движка** (D7); движка нет.
4. **`diff` как артефакт по-прежнему не производится** (D6): свидетель обязан отказать, а не выдумать байты; шаг закрывает **доставку ссылок**, а не появление писателя `kind='diff'`.
5. **`E-24`-доставка ответа человеку** (`Q-17`/`Q-19`) и **`R-75`** (очередь двигает задачу, не спрашивая `TASK_TRANSITIONS`) остаются вне объёма.
6. **`R-55`, `E-48`/`R-66`, `R-69`, `R-71`, `R-62`, `R-64`, `R-67`** — не трогаются.
7. **`MW-071` закрывается частично:** карточка + производный `INDEX.md` + сверка + подключение к гейту. Перенос 20 определений `MW-056…MW-076` в `tasks.json` и переклассификация леджера — **не** этого шага (объём объявлен решением владельца 0.5).

---

## 7. Риски и заготовки дефектов

| Заготовка | Существо | Куда |
|---|---|---|
| **R-78** (условно) | `beads-adapter` без `bindAttempt` → на Beads `assigned → executing` недостижим | записывается, только если D3 не пройдёт |
| **R-79** (условно) | `readArtifactRef` проверяет только форму: свидетель может предъявить ссылку на несуществующий артефакт, и допуск ревью её примет | записывается, если W-EVID подтвердит, что форма остаётся единственным предикатом |
| **R-80** (условно) | `attempt_worktree.head_sha` заполняется только при завершении попытки: окно «гейты прошли — попытка не завершилась» durable-головы не имеет | записывается по факту D5 |
| **R-72**, **R-73**, **R-74**, **R-76**, **R-77** | перевести в «закрыто» в §16 только при доказанной приёмке; `R-68` — снять расхождение статуса | §16 обновляет Lead |

---

## 8. Стоп-условия шага — состояние на входе

| # | Условие | Состояние |
|---|---|---|
| 1 | `R-76` нельзя закрыть без второго решения владельца | **не срабатывает**: D1 закрывает привязку аддитивной операцией в существующей форме; отвергнутые формы названы в §1.1 |
| 2 | Сценарий упирается в `R-65` или `R-75` | **ожидается пройденным**: `R-65` обходится предъявлением эпохи самой попытки (шаг 5); `R-75` не требуется, потому что шаг 7 сделал все свои записи легальными. Проверяется сценарием |
| 3 | Путь к платёжному модельному вызову | **закрыт конструктивно**: `attemptRuntime: 'off'`, сессии — фейки |
| 4 | Два подряд инфраструктурных отказа | нет |
| 5 | Этапный потолок исчерпан | не объявлен |
