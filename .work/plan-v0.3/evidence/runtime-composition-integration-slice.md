# Шаг 7 кампании Runtime Composition — «Review-путь и интегратор» (отчёт исполнения)

**Роль:** Lead шага. **Режим:** исполнение (Agent Team по слотам + сборка Lead'ом).
**База:** `main` `2670913` — checkpoint среза шага 6 (25 путей), дерево после фиксации чистое; предыдущая база кампании `acb9f1d`.
**Замороженный контракт:** `.tmp/runtime-composition/FREEZE-integration.md` (имена, сигнатуры, слоты, границы; §8 — дельта-цепочка).
**Дизайн-проход:** `.work/plan-v0.3/evidence/runtime-composition-integration.md` (4 read-only скаута + карта шва).
**Независимое ревью:** `.work/plan-v0.3/evidence/runtime-composition-integration-review.md`.

**Решения владельца — два батч-вопроса, все ответы совпали с рекомендациями.**
Первый: 0.1 фиксация среза шага 6 (`2670913`); 0.2 review-путь **вместе** с интегратором; 0.3 `R-68` чинится здесь; 0.4 reject-loop входит; 0.5 `R-55` вне шага; 0.6 `E-48`/`R-66` не запускать.
Второй (поднят фальсификацией дизайна, до исполнения): **A** — ребро `controller → @dsh-mywork/gate-runner` и пересборка локфайла разрешены; **B** — `R-73` записывается дефектом, `head-reader` в строке **не** монтируется.

---

## 1. Что сдано (по слотам, один писатель на файл)

| Слот | Файлы | Что сделано |
|---|---|---|
| **W-REVIEW** | `packages/controller/src/review-launch.ts` (new, 1445 стр.), `tests/review-production.test.mjs` (new, 16 тестов) | `afterSettle`: вход по durable `state === 'completed'`, две перехода `assigned → executing → awaiting-review` через `core.transitionTask` + `graph.transition` с CAS, затем `queue.requestReview`. `rule`: вход в `reviewing` для всех трёх вердиктов → `claimReview` → `beginReviewing` → `approveReview` → `reviewing → approved`; reject/escalate задачу дальше двигает очередь. `REVIEW_EVENT_BY_OUTCOME` с литералами на **:114/:115**. Отказы классифицируются **структурно** (`code ∈ MYWORK_ERROR_CODES`), а не `instanceof` — порт графа приходит из пакета со своей копией класса ошибки. `done` не выставляется нигде |
| **W-INTEGRATE** | `packages/controller/src/integration.ts` (new, 1106 стр.), `tests/integration-composition.test.mjs` (new, 16 тестов) | Три порта, которых не было нигде: `IntegrationRecordPort` (над `store`+`reviewQueue`+`graph`), `IntegrationGatePort` — мост над `AttemptGatePort` с головой из `GitPort.resolveHead`, `IntegrationEscalationPort` (писатель `needs-attention` + маркер, без ожидания человека); затем `createIntegrator`. `INTEGRATION_EVENT_BY_STATE` с литералом на **:123**. `packages/execution/src/integrator.ts` **не изменён** — дефекта не нашлось |
| **W-GATE-PROD** | `packages/gate-runner/src/policy.ts` (+377), `tests/gates-policy-production.test.mjs` (new, 16 тестов) | Ровно один новый публичный вход `readGatePolicies(value): Result<readonly GatePolicy[]>` — конфигурационная поверхность, которой не было (`R-68`). Типизированные отказы на каждый класс с неверным `field`, строка-шелл отвергается, а не разбирается; положительный контроль обязателен |
| **W-E2E** | `tests/integration-production.test.mjs` (new, 11 сценариев) | Приёмка на **реальной** композиции `createMyWorkApplication`: решение → попытка → реальные гейты (`node -e`, executable+argv) → `awaiting-review` → допуск ревью по точному head → вердикт → интеграция → `done`; плюс негативные контроли (нет гейта, нет шва доказательств, несогласованный граф — `R-76`) |
| **W-DOC** | `.work/plan-v0.3/evidence/runtime-composition-integration-debt.md` (89 стр.) | Сверка `D19`/`R-10`/`R-12`; главное — у `D19` и у шага 7 **разные `done`** (колонка леджера карточек против `TaskState` графа), поэтому шаг `D19` не закрывает |
| **Lead** | `packages/controller/src/{app.ts,index.ts,scheduler-events.ts}`, `packages/controller/tsdown.config.ts`, `packages/controller/package.json`, `pnpm-lock.yaml`, `scripts/smoke.mjs`, `tests/{scheduler-events,app-store,instance-migration,boundaries}.test.mjs` | Проводка `settle → awaiting-review → очередь → интегратор → done`; монтаж гейт-порта в строке; аллокация `integration-operation` (v13); продюсеры и их пин; осознанные сдвиги пинов |

## 2. Что доказано (приёмка)

1. **Задача доходит до `awaiting-review` в продакшн-композиции**, и `done` из попытки не выставляется никогда: `reviewLaunch.afterSettle` вызывается из того же tracked-work, что и запуск попытки (`app.ts`, сток `admit`), вход гейтится durable-состоянием попытки, а `done` достижим только из `integrating` (`core/src/task.ts:59`). Мутация «убрать переход `executing → awaiting-review`» краснит **7** сценариев приёмки; журнал графа показывает `['ready->assigned','assigned->executing']` без третьего перехода.
2. **Допуск ревью гейтится** (приёмка MW-023): без `gate-result` для точного head очередь отказывает `TASK_CONFLICT` с `details.refusal === 'REVIEW_GATES_MISSING'`, а failing/missing гейт блокирует `done`. Мутация «снять гейт-допуск» краснит ровно гейтовые сценарии (запись становится `requested` для головы, которую ничто не проверяло).
3. **Интегратор — единственный, кто закрывает `done`**: одна интеграция на задачу, повторный вход идемпотентен (тот же `commitSha`/`graphRevision`/`at`, ноль вторых коммитов и ноль вторых переходов графа), конфликт даёт эскалацию и `needs-attention`, а не `done`. Мутация «разрешить `done` при красном гейте» краснит сценарий отказа.
4. **Продюсеры стали достижимыми**: `review.requested`, `review.rejected`, `dependency.closed` — `kind:'producer'`, якоря на строках литералов в `review-launch.ts:114`, `:115` и `integration.ts:123` (вне `tests/`, литерал **в коде**). Пин `tests/scheduler-events.test.mjs` переписан по существу: «пять производителей, четыре `none`», и он по-прежнему краснеет от сдвига якоря — что и произошло в реальности (правка шапки сдвинула литералы на 118/119, пин покраснел немедленно, слот вернул длину).
5. **Ни одного модельного вызова**: живой рантайм — за тумблером `attemptRuntime`, дефолт `'off'`; все сессии в прогонах — фейки; `$DSH_HOME` изолирован под `.tmp`; живой профиль и леджер доски не тронуты.
6. **Гейты шага** — §4 ниже.

## 3. Осознанные сдвиги пинов и границ

| Файл | Сдвиг | Почему |
|---|---|---|
| `scripts/smoke.mjs` | `+6 → +7`, `slice(-6) → slice(-7)`, имя `integration-operation` | седьмая аллокация (`D5`) |
| `tests/app-store.test.mjs` | 6 → 7 ключей и версий, `slice(-7)` | то же |
| `tests/instance-migration.test.mjs` | `-2 → -3`, массивы, новая проверка таблицы `integration_operation` | то же |
| `tests/scheduler-events.test.mjs` | produced/unproduced, «пять недостижимых» → фильтр по `kind`, `claimed` | три продюсера стали достижимыми |
| `tests/boundaries.test.mjs` | новый `bundleSpecifiersOf` для собранных бандлов + `assertNoTemplateImport` + положительный контроль | сканер падал на **своей** дыре, не на границе; см. §5 |
| `packages/controller/package.json`, `pnpm-lock.yaml`, `tsdown.config.ts` | ребро `@dsh-mywork/gate-runner` + `alwaysBundle` | цена `R-68`, разрешена владельцем (решение A) |
| `tests/admission-routing.test.mjs` | **не двигался** | `D1`: review-решение остаётся типизированным `unrouted` |
| `packages/contracts/**`, `packages/execution/**` | **не двигались** | границы шага соблюдены; `integrator.ts` не потребовал правки |

## 4. Гейты шага (замороженный срез)

**Финальный отпечаток** (SHA-256, первые 16 hex, после последней правки по дельте): `app.ts 3A46860DE8F26914` (2023 стр.) · `review-launch.ts 479CAFC415F552F6` (1476) · `integration.ts C733405A1938D4EB` (1106) · `tests/review-production.test.mjs 7922E5DD3A9AC5E7` (977); прочие файлы без изменений с прогона 2 — `index.ts B9F29F75BFF571CE`, `scheduler-events.ts 6648C198B221C8D8`, `gate-runner/policy.ts 26E5F4ACCD32BCD8`, `tsdown.config.ts 26C3964D9618639E`, `package.json F560BBFB221E48E0`, `smoke.mjs 7BE4B1350A16D9E4`, `tests/integration-production.test.mjs 248756B49B9A4C5B`, `tests/integration-composition.test.mjs C93C768A042E129B`, `tests/gates-policy-production.test.mjs FD38FEF40F2612B9`, `tests/boundaries.test.mjs 7FE5F92A4EFF7887`. Отпечаток прогона 2 (`app.ts 8459A35E5B291837`, `review-launch.ts DEA31917A384D06B`, `tests/review-production.test.mjs 1D541064E7CF3F5F`) относится к ревизии, которую проверяла дельта, и сохранён как её якорь. `tests/integration-production.test.mjs` 1533 строки.

**Прогон 3 — окончательный, после правок по дельте (D1, D2, D3):** `corepack pnpm -r run typecheck` exit 0; build exit 0; `node scripts/smoke.mjs` exit 0 «all steps passed»; `node --test --test-isolation=none "tests/**/*.test.mjs"` → **1383 tests / 1383 pass / 0 fail / 0 skipped**, exit 0; `node scripts/check-plan-citations.mjs` → PASS (scope=full); `git status --porcelain` → 24 пути, состав не изменился.


**Прогон 1** — срез после сборки композиции, до независимого ревью: typecheck 0; build 0; smoke 0 «all steps passed»; полный набор **1380/1380, fail 0, skipped 0**; `tests/boundaries.test.mjs` **32/32**; новые точечные + регрессии **115/115**; пины аллокаций и продюсеров **82/82**.

**Прогон 2** — тот же гейт целиком, **после правок по ревью** (F2, F3, F6, F7, F8):

| # | Команда | Exit | Наблюдение |
|---|---|---|---|
| 1 | `corepack pnpm -r run typecheck` | **0** | все проекты |
| 2 | `NODE_OPTIONS=--max-old-space-size=8192 corepack pnpm -r run build` | **0** | полная рекурсивная сборка (`.tmp/s7-gate2.log`) |
| 3 | `node scripts/smoke.mjs` | **0** | `smoke: all steps passed` |
| 4 | `node --test --test-isolation=none "tests/**/*.test.mjs"` | **0** | **1382 tests / 1382 pass / 0 fail / 0 skipped** (база шага 6 — 1322; +60 новых) |
| 5 | `node --test --test-isolation=none "tests/boundaries.test.mjs"` | **0** | **32/32**; `execution` — по-прежнему только `node:crypto`; бандл контроллера — только `@deepseek-ai/cordis` + `node:*` |
| 6 | точечные + регрессии: `review-production` (16), `integration-composition` (16), `integration-production` (11), `gates-policy-production` (16), `worker-no-done` (3), `authority`, `review-{queue,reject,staleness,evidence}`, `integrator-{admission,commit,conflict,finalize,gates}` | **0** | **115/115** — прогон 1; после правок F2/F3 сьют ревью-пути **16/16** |
| 7 | `scheduler-events`, `app-store`, `instance-migration`, `admission-routing` | **0** | 82/82 — пины продюсеров и аллокаций сдвинуты осознанно; `admission-routing` **не сдвинулся** (`D1`) |
| 8 | `git status --porcelain` до и после гейта | — | состав 24 путей совпал: гейт не создал и не потерял ни одного пути |

**Мутации, проверенные исполнителями (каждая восстановлена, после каждой — зелёный повтор).**
W-E2E: (а) убрать переход `executing → awaiting-review` → **7 fail**, журнал графа `['ready->assigned','assigned->executing']`, зелёными остались только негативные контроли; (б) снять гейт-допуск в очереди → **2 fail**, ровно гейтовые сценарии (ревью допущено для головы, которую ничто не проверяло); (в) разрешить `done` при красном гейте → **1 fail**, и промежуточная форма мутации показала двухслойность защиты (`finalizeRow`-guard ловит то, что пропускает `passing = true`).
W-REVIEW: убрать вход в `reviewing` для reject → два теста красных; **нейтрализовать догоняющий хоп approve (F2)** → красный ровно F2-тест; **вернуть `instanceof` (F3)** → красный F3-тест с наблюдением, совпавшим с ревьюерским (`ADAPTER_UNAVAILABLE` вместо `STALE_REVISION`).
W-GATE-PROD: метка причины и корневой чек `readGatePolicies` → по одному красному каждый.

**Невоспроизводимые утверждения — закрыты.** Независимое ревью (проход 1) не смогло проверить заявления о мутациях и не нашло в отчёте ни прогонов гейтов, ни журнала мутаций (находка F4): на момент ревью §4 был заглушкой. Обе таблицы выше — это и есть закрытие F4; ревизия, к которой они относятся, зафиксирована отпечатком, а расхождения по номерам строк исправлены.



## 5. Дефекты, записанные шагом

| ID | Дефект |
|---|---|
| **R-72** | `REASON_REVIEW_PATH_NOT_COMPOSED` (`admission-routing.ts:219`) перестаёт быть точной про развёртывание: review-путь скомпонован, но маршрутизатор по-прежнему не маршрутизирует review-решения. Значение не менялось — замороженная поверхность шага 4 |
| **R-73** | **Голова попытки не фиксируется, гейты пинятся к базе.** `worktree-adapter/src/adapter.ts:317-326` не кладёт `headSha` → `worker.ts:395` берёт `baseSha` → пин уходит в гейты. Писатель головы `settleAttemptWorktree` не вызывается нигде. Следствие: живой head-reader отверг бы каждую попытку с коммитом (`GATE_HEAD_MOVED`), а `approveReview` не прошёл бы для неё и без него. Решение владельца B: дефект записан, head-reader не монтируется |
| **R-74** | **Ссылки на артефакты попытки недостижимы снаружи**: `diff`/`workerReport`/`contextSnapshot` обязательны для допуска ревью, но `kind='diff'` не пишет никто, в таблице `attempt` нет колонок ссылок, `AttemptLaunchRecord` не несёт `report.artifactRefs`. Поэтому пакет доказательств — шов развёртывания |
| **R-75** | **Очередь двигает задачу, не спрашивая доменную таблицу**: `ReviewQueue.moveTask` (`review-queue.ts:1624`) не проверяет `core.TASK_TRANSITIONS`. Шаг 7 сделал все свои записи легальными (вход в `reviewing` перед вердиктом), но вопрос «должна ли очередь проверять ребро» остаётся открытым долгом |
| **R-76** | **Привязка попытки не пишется в граф**: `assertTaskInvariants` отказывает задаче в `assigned` без `activeAttemptId` (`core/src/task.ts:147-154`), а записать его не может никто — у `TaskGraphPort.transition` нет такого поля (`contracts/src/taskgraph.ts:179-197`), проекция саги в `assigned` несёт только `expectedAssignee` (`execution/src/service.ts:787`), а beads-адаптер слова `activeAttemptId` не содержит вовсе. Значит в развёртывании на Beads задача не входит в `executing`, и приёмка №1 держится на согласованной фикстуре — это названо, а не обойдено |

## 6. Что шаг НЕ доказывает

Перечень — в `.work/plan-v0.3/evidence/runtime-composition-integration.md` §6 (дефекты `R-72`…`R-76`, отказ от ревью-сессии, недоставляемый `dependency.closed`, тумблер `'off'`, `E-52`/`R-55`/`E-48`/`E-24`-доставка вне шага). Отдельно: **отклонение от §0.3 брифа** — владелец одобрил «head-reader в строке», он не монтируется, потому что `R-73` делает монтаж самоподрывающимся; читатель остаётся инъектируемой опцией `gateHeadReader`.
