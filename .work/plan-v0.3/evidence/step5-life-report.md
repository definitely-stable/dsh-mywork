# Шаг 5 · W-LIFE · E-46/E-47/E-49 — врезка восстановления и детектора в композицию (§49/§50)

- **Карточка:** `task-5` (доска DSH, слот **W-LIFE**), кампания Runtime Composition, шаг 5.
- **Режим:** execute (автор). Вердикт отчёта — `READY_FOR_REVIEW`.
- **База:** `main` HEAD `5e67f53`, рабочее дерево грязное — незакоммиченные слайсы шагов 1–4 (чужая работа). Коммитов, push, stash не делалось; `git` — только на чтение.
- **Мои пути записи (и только они):** `packages/controller/src/app.ts`, `tests/recovery-composition.test.mjs`, `.work/plan-v0.3/evidence/step5-life-report.md`.
- **Чужие файлы не тронуты:** `packages/execution/src/reconcile.ts`, `stall.ts`, `service.ts`, `index.ts`, `packages/evidence/**`, `packages/contracts/**`, `packages/storage/**`, `scheduler-arming.ts`, `admission-routing.ts`, `instance-binding.ts`, `team-state.ts`, `agent-liveness.ts`, `heartbeat.ts`, `runtime-root.ts`, `packages/controller/src/index.ts` — только чтение.

## 0. Проверка зависимости

| Условие | Доказательство |
|---|---|
| Замороженный канон прочитан по якорям | `runtime-composition-recovery.md` §3 (`:39-51`), §4.1–§4.4 (`:56-84`), §5 (`:99-106`), §6 (`:110-117`), §7 (`:120-126`), §8 (`:129-137`), §9 (`:140-152`), §10.1 (`:157-196`), §10.2 (`:198-206`), §10.3 (`:208-273`), §10.4 (`:275-301`), §10.5 строка W-LIFE (`:311`), §10.6 (`:322`), §11 критерии 1–5, 9, 11, 15 (`:338-352`), §12 (`:356-370`), §14 (`:391-404`) |
| `createReconciler` (W-RECON) — не скелет | `packages/execution/src/reconcile.ts` (416 строк, mtime 01:36:19); `Select-String 'not implemented yet'` — пусто; `node -e "require(...lib/index.js).createReconciler"` → `function`. Расширение `epoch?: () => number \| undefined` пришло по ходу работы (`:188`), проводка сделана под него |
| `detectStalls` / `liveStallAttempts` / `stallEscalationRequest` / `createStallEscalator` (W-STALL) | `packages/execution/src/stall.ts` (419 строк): `detectStalls:176`, `liveStallAttempts:123`, `createStallEscalator:335`, `escalate(requests):413`, meta из запроса `:367-373`; скелетов нет |
| `readAttemptActivity` (W-EVID) | `packages/evidence/src/audit.ts:215-236` — один `SELECT attempt_id, MAX(occurred_at) … GROUP BY attempt_id` |
| `ClaimSaga.refusals()` (W-LATE) | `packages/execution/src/service.ts:1488-1490` — счётчик в замыкании саги; в моей проводке не используется (карточка его не требует, `staleFence` живёт в тесте W-LATE) |
| Barrel-экспорты | `packages/execution/src/index.ts:85` (`liveStallAttempts`), там же `createReconciler`, `detectStalls`, `stallEscalationRequest`, `createStallEscalator`, `DEFAULT_STALL_AFTER_MS`. Проверено на собранном бандле: `detectStalls=function liveStallAttempts=function createStallEscalator=function createReconciler=function STALL_REASON=string DEFAULT_STALL_AFTER_MS=number` |
| Значение каталога уже в дереве | `packages/contracts/src/board.ts:372` (`attempt-stalled` в union), `:383` (восьмой элемент `NEEDS_ATTENTION_REASONS`). Мои тесты проверяют обе причины через `contracts.NEEDS_ATTENTION_REASONS.includes(...)` |
| `attempt_task_live_lease` — то, что освобождает рипер | `packages/execution/src/schema.ts:135` — частичный уникальный индекс `WHERE settled_at IS NULL`; освобождение наблюдаемо как `settled_at IS NOT NULL` |
| Часы, лидерство, отчёт | `packages/lease/src/lifecycle.ts:56-61` — `ReconcileReport.operations` = «сколько незавершённых операций реконсилер **довёл**», `leases` = «сколько просроченных аренд **или попыток** он вернул». Это определение — основа решения по числам отчёта (§4 п.5) |

**Два решения по ходу, названные явно** (оба согласованы с Lead'ом перепиской, оба отражены в обновлённом каноне):

1. **Счётчики §10.4.** Lead добавил восьмой счётчик `unavailable` и развёл три исхода: `refused` — граф отказал с кодом, `unavailable` — граф не разрешился вообще (нет смонтированного `taskgraph`), `failures` — только неожиданный бросок пасса (+`lastError`). Проводка и тесты — по обновлённой форме.
2. **Эскалатор — один на два вызывающих.** `StallEscalator.escalate(requests)` принимает `StallEscalationRequest {taskId, attemptId?, reason, detail}`; `RecoveryAttention` рипера структурно совместим с ним, поэтому рипер зовёт `escalate(outcome.attention)` **без** выдуманных полей, а детектор — `escalate(findings.map(stallEscalationRequest))`. Первоначальный вариант (конвертация attention→`StallFinding` с фиктивными `workspaceId`/`agentId`/`silentForMs`) отброшен: в коде его нет.

## 1. Что сделано

`packages/controller/src/app.ts` (1398 строк; 13 точек, все аддитивные):

| Точка | Что | Где |
|---|---|---|
| `MyWorkApplicationOptions.stallAfterMs` | опция §4.2 с дефолтом `DEFAULT_STALL_AFTER_MS` (30 мин) | `:333-354` |
| Валидация опции | `Number.isSafeInteger(stallAfterMs) && stallAfterMs > 0`, иначе `ControllerRuntimeError('invalid-input')` — на композиции, а не на первом тике | `:566-579` |
| `StallDetectionSnapshot` | замороженная форма §10.4 (8 полей, `lastError?`) | `:376-404` |
| `MyWorkApplication.stallDetection` | read-only поверхность: снапшот с композиции, нули до `start()` | `:516-532` (объявление), `:1163-1178` (геттер) |
| Один эскалатор | `createStallEscalator({graph, clock})` — создан на композиции, потому что рипер эскалирует **до** блока `phase==='active'`, а детектор — после; два эскалатора были бы двумя книгами дедупа над одним графом | `:735-750` |
| Счётчики | один изменяемый рекорд, наружу — `Object.freeze`-снапшот | `:752-768` |
| `countEscalations` | один исход → один счётчик; строка диагностики — **только на переход** | `:770-803` |
| `detectStallPass` | `saga.liveAttempts()` → `liveStallAttempts` → `store.read(readAttemptActivity)` → `detectStalls({now, attempts, activity, stallAfterMs})` → эскалатор; ничто не бросается наружу | `:805-853` |
| `recoverUnfinishedWork` | `createReconciler({saga, clock, decidedBy: instanceId, epoch: () => runtime?.info().epoch, liveness?})` → `reconcile()` → `attention` тем же эскалатором | `:850-910` |
| `safetyForward.reconcile` | `arming?.safety.reconcile()` → `detectStallPass()` — порядок §4.4, один таймер | `:921-932` |
| Хук `reconcile` | строка диагностики **не изменена по формату**; рипер — до возврата отчёта; наружу **ровно** `{operations, leases}` | `:1263-1283` |
| Числа отчёта | `operations = recovery.operations`, `leases = leadership.staleLeasesReclaimed + recovery.leases` | `:1280-1281` |
| Область пасса | без `workspaceId`: корень ведёт инсталляцию, сужение до одного workspace оставило бы попытки остальных неотремонтированными | `:821-823`, `:835`, `:839` |

`tests/recovery-composition.test.mjs` (643 строки, 7 тестов) — на **реальном** `controller.createMyWorkApplication` + `FakeClock` + `tests/lib/tmp-home.mjs`, с сырым `SELECT` по `attempt` и записью переходов самого графа:

| # | Тест | Строка | Что доказывает |
|---|---|---|---|
| 1 | активация сеттлит истёкшую аренду, освобождает слот и эскалирует задачу | `:329` | §11.1 (сырой `settled_at`), §11.2 (причина из каталога), §11.3 (нет второй попытки), §11.11 (форма отчёта) |
| 2 | вторая активация ничего не сеттлит и не двигает граф | `:376` | §11.5 (`operations 0 / leases 0`, штамп не перезаписан, переходов столько же) |
| 3 | развёртывание без ответа о живости не трогает ни попытку, ни задачу | `:413` | §11.4 + контроль: планировщик не армлен, `runs === 0` — «ничего не случилось» это решение рипера, а не несостоявшийся тик |
| 4 | safety-тик поднимает тишину один раз и отвечает `already` на следующем | `:448` | §11.2 (`attempt-stalled`), §11.3 (не перезапускает и не отзывает), §11.9 (дедуп как `already`), §11.15 (строка на переход, не на тик) |
| 5 | нечитаемый граф не роняет тик: растёт `unavailable`, не `failures` | `:537` | §10.5 (обновлённая формулировка) + таймер жив |
| 6 | нечитаемый журнал — это `failures` + `lastError`, тик жив | `:581` | собственный гвард композиции (`escalate` не бросает, значит бросок может прийти только отсюда) |
| 7 | `stallAfterMs` валидируется на композиции, снапшот существует до `start()` | `:620` | новая опция и нулевой снапшот (в т.ч. отсутствующий `lastError` при `exactOptionalPropertyTypes`) |

## 2. Команды → exit → наблюдение

| Команда | exit | Наблюдение |
|---|---|---|
| `corepack pnpm -r run typecheck` | 0 | все пакеты `Done`, включая `packages/controller` |
| `node ..\..\scripts\with-build-lock.mjs controller node ../../node_modules/tsdown/dist/run.mjs` (из `packages/controller`) | 0 | `lib\index.js 746.78 kB │ gzip: 193.30 kB`, `Build complete in 79ms`; SHA256 `CAEDEDEAF37CE48FC78838F0ED395DCA3DC60FDB1A7884D9D6F15E96A6CECB9A`, 746777 байт |
| `node --test --test-isolation=none tests/recovery-composition.test.mjs` | 0 | `tests 7 / pass 7 / fail 0`, `duration_ms ≈ 9.4 s` |
| `node --test --test-isolation=none tests/controller-reconcile-order.test.mjs tests/controller-heartbeat.test.mjs tests/app-lifecycle.test.mjs` | 0 | `tests 12 / pass 12 / fail 0` — включая `deepEqual(reconcileReport, {operations: 0, leases: 0})` и `reconcileReport.leases === 1` в сценарии takeover |
| `node --test --test-isolation=none tests/scheduler-safety-reconcile.test.mjs tests/scheduler-arming.test.mjs tests/app-subsystems.test.mjs tests/controller-lifecycle.test.mjs tests/controller-modes.test.mjs tests/app-store.test.mjs` | 0 | `tests 36 / pass 36 / fail 0` — тот же `safetyForward`, критерий 15, и пин R-57 «новой аллокации миграции нет» |
| `node scripts/smoke.mjs` | 0 | `smoke: all steps passed`; семейства `mount/reconcile/stop` по 1, строка reconcile по-прежнему `^dsh-mywork: reconciled .+: \d+ staged operation\(s\), \d+ open claim\(s\), \d+ stale lease\(s\)$` |

Все прогоны — против **финального** собранного бандла (SHA256 выше). Полный набор тестов и мутации не запускались: карточка их запрещает для этого слота (§12 — зона Lead'а).

## 3. Evidence по критериям

| Критерий §11 | Доказательство (наблюдаемое значение) |
|---|---|
| **1.** Рипер видит часы и освобождает слот | сырой `SELECT`: `attempt-op-life-1` → `state="timed-out"`, `settled_at=6001` при `lease_expires_at=6000` (часы сдвинуты на `CLAIM_LEASE_MS + 1`); `count(*) … WHERE settled_at IS NULL` = 0 — это ровно условие частичного уникального индекса `attempt_task_live_lease` (`schema.ts:135`), то есть слот действительно свободен для новой живой попытки. Отчёт активации `{"operations":0,"leases":1}`. **Про «обоими путями» в обновлённом §11.1:** этот тест доказывает путь **терминальной** саги (`settle`/`timed-out`) — единственный, который параметризован проводкой (`epoch`); путь **открытой** саги (`revoke`) композиция не выбирает (ветку решает сам пасс по `openIntents()`), поэтому он доказан на уровне пасса в `tests/recovery-scenarios.test.mjs` (W-RECON), а не подменён здесь фейком |
| **2.** Причина из каталога | переход рипера: `{"to":"needs-attention","expectedRevision":2,"reason":"lease-lost-without-successor","attemptId":"attempt-op-life-1"}`; переход детектора: `reason="attempt-stalled"`. Обе проверены `contracts.NEEDS_ATTENTION_REASONS.includes(...)` |
| **3.** Автоперезапуска нет | после прохода `attempt` для задачи — ровно 1 строка (та же), `graph.claims.length === 1`, `settled_at` у детекторного сценария остаётся `null` |
| **4.** Неизвестная живость не трогает попытку | без `agentLiveness`: `settled_at = null`, `settled_at IS NULL` = 1, задача осталась `assigned`, `escalations === []`, отчёт `{0,0}`; контроль — `schedulerArming.snapshot().armed === false` и `stallDetection.runs === 0` |
| **5.** Идемпотентность рипера | вторая активация того же состояния: `{"operations":0,"leases":0}`, `settled_at` не перезаписан (`6001`), число переходов в `needs-attention` не изменилось |
| **9.** Дедуп наблюдаем | второй тик: `findings 2 / escalated 1 / already 1`, переходов в графе по-прежнему 1. Дедуп доказан **перечитыванием состояния** (`graph.get` → `already`), а не таблицей переходов: фейк графа повторный переход в тот же статус **разрешает** (как реальный Beads), `canTransitionTask` в фейке не вызывается |
| **11.** Отчёт хука не расширен | `Object.keys(report).sort() === ['leases','operations']`; `tests/controller-heartbeat.test.mjs:168-172` зелёный (`leases === 1`); `tests/controller-reconcile-order.test.mjs:154,290` зелёные (`deepEqual {0,0}`) |
| **15.** Диагностика не сломала пины | перехваченный stderr: ровно одна строка, и она совпадает с полной формой `^dsh-mywork: stall escalated 1 task\(s\) to needs-attention: T-life-1\n$` — то есть не начинается на `dsh-mywork: reconciled ` и не матчит `dsh-mywork: scheduler (not armed\|armed\|disarmed) `; на второй тик — **ни одной** новой строки; в том же перехвате присутствует строка `dsh-mywork: reconciled …` (положительный контроль, что перехват вообще работает); `smoke` и `tests/scheduler-arming.test.mjs` зелёные |
| **(г) карточки** | нечитаемый граф: `{"runs":2,"findings":1,"escalated":0,"already":0,"refused":0,"unavailable":1,"failures":0}`, `ticks=2`, `consecutiveFailures=0`, `running=true`; отдельно нечитаемый журнал: `{"runs":2,"findings":0,"escalated":0,"already":0,"refused":0,"unavailable":0,"failures":1,"lastError":"no such table: audit_events"}`, `running=true` |

**Кандидаты в мутационные проверки §12 (для Lead'а, не запускались мной).** Мой тест убивает мутацию «убрать `expectedRevision` из перехода» иначе, чем это делает фейк: он не enforce'ит CAS, но утверждает `moved[0].expectedRevision === <ревизия, прочитанная перед тиком>` — без поля утверждение падает. Мутации «игнорировать `stallAfterMs`» и «не отзывать аренду» ловятся тестами 1 и 4 соответственно (в тесте 4 порог `stallAfterMs: 1000` против 60 000 мс тика, в тесте 1 — сырой `settled_at`).

## 4. Ограничения (названные, не умолчанные)

1. **Детектор живёт только на safety-тике планировщика (R-62).** Если развёртывание не армлено (неполное наблюдение — например, нет `agentLiveness`) или таймер ушёл в `retire` по пределу последовательных отказов, детектор молчит вместе с ним. Это **названное ограничение, а не гарантия**: собственной живости у детектора нет, и это цена решения «один таймер, один владелец» (§14.1). В тесте 3 это видно как `armed=false, runs=0`.
2. **Детектор не гейтится на `admitting` и на удержании лидерства.** Пассивный, но живой контроллер продолжает прогонять пасс (как и §16.2-компенсация шага 4). Гейт по `admitting` был бы хуже: он закрыт и ADR020-холдом, а пауза — не повод перестать замечать застрявшую работу. От второго эффекта защищает не флаг здесь, а CAS графа по ревизии и состояние самой задачи (второй писатель получает `already`).
3. **Исходы эскалации рипера не попадают ни в один счётчик.** Форма §10.4 — счётчики **детектора**, а отчёт хука обязан остаться `{operations, leases}`; поэтому `unavailable`/`refused` рипера не видны в поверхностях. Наблюдаемое: состояние графа и `leases` в отчёте. Если рипер снял аренду, а эскалация не удалась (нет `taskgraph`), задача остаётся `assigned` без человеческого сигнала — это остаток, а не забытый случай.
4. **`liveness` — платформенный реестр по durable `agentId` попытки.** `options.agentLiveness.isLive(agentId)` — единственный источник живости на этом шве; развёртывание, у которого пространства имён идентичностей и сессий различаются, обязано передать свой порт. Id, которого реестр не знает, отвечает `false` = «агент исчез» → отзыв + эскалация: fail-closed и видимый человеку, а не «оставить слот занятым по предположению».
5. **`operations` сменил смысл на контрактный.** Было «сколько незавершённого найдено» (`pendingOperations + openClaims`), стало «сколько доведено» (`lease/src/lifecycle.ts:56-61`). Следствие: staged plan-мутации (ADR020-холд) и саги, которым пасс отказал, в отчёте не считаются — они видны в неизменённой строке диагностики как наблюдение. Это осознанное чтение контракта, а не потеря счётчика.
6. **`leases` складывает два вида аренд** — просроченную аренду контроллера (`leadership.staleLeasesReclaimed`) и отозванные/сеттлнутые аренды попыток (`recovery.leases`). Так требует пин `tests/controller-heartbeat.test.mjs:168-172` (там ровно 1) и определение поля («stale leases **or attempts**»). В сценарии 1 вклад контроллера равен 0 (первый контроллер отпустил аренду штатно) — это подтверждается тестом 2, где `leases === 0` на чистой повторной активации.
7. **Мутационные проверки не запускались** — карточка запрещает их для этого слота; §12 закреплён за Lead'ом. Полный набор тестов тоже не запускался (запрещён карточкой); прогонялись 10 файлов, перечисленных в §2, плюс smoke.
8. **`refusals()` (W-LATE) в проводке не используется.** Карточка требует счётчик `refusals` только как поверхность саги; `stallDetection` — поверхность §50, и `staleFence` в неё не входит (§4.3: счётчик живёт в замыкании саги, наружу — `ClaimSaga.refusals()`). Это не пропуск: критерий 13 проверяется тестом W-LATE.

## 5. Статус

`READY_FOR_REVIEW`. Гейты зелёные (typecheck, сборка `controller`, `tests/recovery-composition.test.mjs` 7/7, три регрессии 12/12, шесть смежных наборов 36/36, smoke). Независимое ревью и мутационные проверки — за Lead'ом: карточка прямо запрещает этому слоту субагентов и мутации, поэтому дефолтный hand-off в ревью из этого отчёта не запускается.
