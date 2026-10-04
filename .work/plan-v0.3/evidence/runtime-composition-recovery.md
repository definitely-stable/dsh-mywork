# Шаг 5 · Восстановление и застрявшие попытки (§49/§50, группа M) — дизайн-проход

- **Предмет:** шаг 5 кампании Runtime Composition. Канон — группа M плана (`21-STEPS-execution.md:969-1034`): `E-46` (reconcile-сценарии §49), `E-47` (детектор застрявших без LLM), `E-49` (счётчик позднего отказа). `E-48` **вынесен** решением владельца (§5, решение 1).
- **База:** `main` HEAD `5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4` + незакоммиченные слайсы шагов 1–4 (68 грязных путей, `git stash list` пуст). Чекаут платформы `C:\Reposit\deepseek-harness\deepseek-harness` (DSH `0.2.0-rc.2`). **Дата:** 2026-10-03/04.
- **Дизайн-проход:** шесть read-only скаутов (S-A…S-F), бриф — в §3; их полные отчёты — `.tmp/step5/scout-{A..F}.md`.
- **Статус:** дизайн заморожен до спавна исполнителей. Приёмка принадлежит владельцу.

---

## 1. Вердикт дизайн-прохода

Шаг **испполним** и распадается на три модуля с непересекающимися файлами плюс одну правку композиции. Четыре пункта канона **неисполнимы как написаны** и заменены на исполнимое прочтение (§4.5):

1. `E-46`/`E-47` называют файлом `packages/controller/src/runtime-root.ts` — там нет ни таймера, ни store: это портовый рантайм лиза (`runtime-root.ts:9-13`, хук `reconcile` — **раз на активацию**, `runtime-root.ts:137-140`). Настоящий шов — `app.ts:986-999`, чей комментарий сам говорит «settled by the recovery group (MW-031), which owns the §49 scenarios».
2. `E-47` требует «`tests/board.test.mjs` → без новых падений»: файл **обязан** упасть — `tests/board.test.mjs:603` пинит `NEEDS_ATTENTION_REASONS.length === 7`, `:604-612` — весь список литералами.
3. `E-48` неисполним: его проверка бюджета на входе в admission (`21-STEPS-execution.md:1014`, ссылка на приватную `core/src/scheduler.ts:554 budgetVerdict`) по контракту даёт **deferral** (`budget-refused` — значение `SCHEDULER_SKIP_REASONS`), а не эскалацию; продьюсера расхода попыток в продакшне нет (`chargeConsumption` — только тесты), `scheduler-state.ts:217` не кладёт `budget` в воркера. Требуется продьюсер, которого не называет ни один шаг.
4. `E-49` в части «неавторизованный не пишет в append-only журнал» — про **поток управления**, а не грант: триггеры БД (`evidence/src/schema.ts:92-97,121-122`) запрещают UPDATE/DELETE/REPLACE, но не INSERT. Счётчик обязан жить в памяти, и это записывается явно.

Плюс мёртвые ссылки: `stallAfterMs` «до `D05`» (D05 про шаги и токены), `E-47` перечисляет 6 букв при гейте `pass 7`, `E-49` ссылается на `service.ts:413` (там `eventId`, реальный отказ — `:524`).

---

## 2. Проверка зависимости (что принято до шага 5)

| Условие | Доказательство |
|---|---|
| Шаг 4 исполнен, отревьюен, находки закрыты | `evidence/runtime-composition-admission-slice.md` §5, §10 (`PASS WITH FINDINGS` → `FIXES VERIFIED`) |
| Планировщик вооружён; адмиссия маршрутизируется в §9-сагу | `controller/src/scheduler-arming.ts`, `controller/src/admission-routing.ts`; `app.ts:1041-1065` |
| Хук `reconcile` активации существует и зовётся **до** admission | `runtime-root.ts:137-140`; `lease/src/lifecycle.ts:236-238`; `MYWORK_STARTUP_STEPS=['lease','stores','reconcile','admission']` (`runtime-root.ts:53-58`) |
| Сага умеет `recover`/`revoke` и отдаёт живые попытки | `execution/src/service.ts:179-196` (`claim`, `settle`, `recover`, `revoke`, `attemptOf`, `liveAttempts`, `openIntents`) |
| Передано долгом шагом 4 | `runtime-composition-admission-slice.md:187`: «**Reaper'а попыток нет** … `leaseExpiresAt` не сравнивается с часами нигде, `ClaimSaga.recover()` вызывается только тестами … **закрывает MW-031**» |
| Базовая линия прогона | 1236/1236 на R3 шага 4 (`runtime-composition-admission-slice.md:135`) |
| Бюджет | `node scripts/run-counter.mjs status` → «прогон 0 за сутки, 3 за этап» (сутки сменились) |

**Триггеры реестра, проверенные шагом:** **R-61** (триггер «отчёт кампании» — сработал, закрывается записью, §5 решение 6); **R-63** (класс «пин, который приходится править каждой аллокацией») — шаг **не аллоцирует миграцию**, поэтому не срабатывает, но обязан это назвать; **R-59** (гонка повторного `start()`) — не трогается, второго вызывающего `start()` шаг не добавляет; **R-55** — не трогается (правка `contracts` здесь только аддитивная в `board.ts`, домена authority не касается); **R-62** — не трогается, но становится **видимым остатком** выбранной врезки (§14).

---

## 3. Карта шва (кто и что делает сегодня)

| Место | Что там сейчас | Что делает шаг 5 |
|---|---|---|
| `app.ts:986-999` — хук `reconcile` | наблюдения: `plans().pending().length`, `saga.openIntents().length`, `leadership.staleLeasesReclaimed`; одна строка диагностики | **настоящее восстановление**: `saga.recover` для открытых саг, `saga.revoke` для истёкших аренд; наружу — ровно `{operations, leases}` |
| `app.ts:660-664` — `safetyForward` | `reconcile: async () => { await arming?.safety.reconcile() }` — единственный периодический хост (safety-тик планировщика, интервал 60 000 мс, `contracts/src/scheduler.ts:263`) | **дополняется** прогоном детектора застреваний после safety-reconcile; порядок и один таймер сохранены |
| `app.ts:1041-1065` — блок `phase==='active'` | создание планировщика и арминга | создание эскалатора застреваний (граф + часы) и thunk-источника наблюдений |
| `packages/execution/src/reconcile.ts` | **отсутствует** | новый модуль: рипер и §49-сценарии через фасад саги |
| `packages/execution/src/stall.ts` | **отсутствует** | новый модуль: чистая `detectStalls`, читатель наблюдений, эскалатор перехода в `needs-attention` |
| `packages/evidence/src/audit.ts` | `appendAuditEntry`, `readAuditLog` (фильтры workspace/type/limit) | аддитивно: `readAttemptActivity` — `MAX(occurred_at) GROUP BY attempt_id` (владелец таблицы сам отдаёт запрос) |
| `packages/execution/src/service.ts` | отказ `STALE_FENCE` (`:522-528`) возвращается **до** любых записей (`:1056-1074`) | аддитивно: счётчик отказов в замыкании саги + read-only `ClaimSaga.refusals()` |
| `packages/contracts/src/board.ts:356-381` | 7 причин, `attempt-stalled` нет | аддитивно: `attempt-stalled` **в конец** каталога (+ пин `tests/board.test.mjs` 7→8) |

---

## 4. Что именно решается

### 4.1. Рипер аренд (E-46, активация)

- **Когда:** один раз на активацию, внутри существующего порядка `acquire → openStores → reconcile → admissionHold` (`lease/src/lifecycle.ts:236-238`) — «reconcile до admission» обеспечен порядком, а не новым кодом.
- **Кого трогает:** живые попытки (`saga.liveAttempts()`), у которых `leaseExpiresAt <= now` **и** живость агента не «неизвестно». Правило «unknown ≠ zero» взято у `controller/src/agent-liveness.ts:47-52`: `liveness === undefined` ⇒ попытка **не трогается** (запись `skipped`, `why: 'liveness-unknown'`).
- **Что делает — два пути, различаемые по состоянию саги, а не по коду отказа:**
  1. **сага открыта** (попытка принадлежит одному из `saga.openIntents()`) → `saga.revoke({operationId, action: <revoke-значение из contracts/claim.ts>, decision})`: она сеттлит попытку (`settleAttempt`, `settled_at`) и тем освобождает слот (`attempt_task_live_lease`, `execution/src/schema.ts:135`);
  2. **сага терминальна** → `saga.settle({authority: {attemptId, expectedRevision: attempt.revision, controllerEpoch: epoch(), expectedFence: attempt.fence, at: clock.now()}, to: 'timed-out', meta})`. Штатный `claim` завершает сагу как `completed` (`service.ts:834`) и **оставляет попытку живой**, а `revoke` на терминальном intent отказывает `TASK_CONFLICT`/`claim-settled` (`service.ts:1411-1443`), до `settleAttempt` не доходя; `settle` — единственный путь, который пишет `settled_at` для этой (массовой) популяции. `epoch()` вернул `undefined` ⇒ `skipped`/`epoch-unavailable`, без выдуманного значения.
  **Найдено независимой фальсификацией 2026-10-04:** первая редакция §4.1 утверждала, что `revoke` покрывает обе популяции — опровергнуто пробой (`.tmp/step5/falsify/VERDICT.md` §1).
  **Отступление, названное явно (эпоха).** `settle` требует, чтобы `meta.controllerEpoch` **совпадал** с эпохой попытки (`service.ts:561`; `core/src/guards.ts:117-132` — проверка на равенство), а `authority.controllerEpoch` в проверке владения не участвует. Поэтому проход кладёт в `authority.controllerEpoch` **текущую** эпоху («кто действует»), а в `meta.controllerEpoch` — **эпоху самой попытки**: иначе массовый путь получает `LEASE_LOST` и не освобождает ничего (проба `.tmp/step5/probe-settle.mjs`: с текущей эпохой в `meta` — `LEASE_LOST`, `live:1`; с эпохой попытки — `ok`, `settled_at` записан, `live:0`). Настоящий гвард против чужого воркера — `expectedFence` против fence **задачи** (`STALE_FENCE` до любой записи) плюс предусловие «аренда истекла». Обход **не** выдаётся за правильную семантику: кандидат в реестр — «`assertControllerEpoch` строже собственного назначения (документирован только запрет *старой* эпохи мутировать работу новой), поэтому восстановление после failover не может честно осесть попытку прежней эпохи»; честная правка — recovery-операция уровня саги с правилом «текущая эпоха + истёкшая аренда», а не равенство.
- **Эскалация (решение владельца 2):** задача уходит в `needs-attention` причиной **`lease-lost-without-successor`** — существующее значение каталога. **Автоперезапуска нет**: шаг не создаёт новую попытку и не возвращает задачу в `ready`.
- **Открытые саги** (claim без Attempt) доводятся `saga.recover(...)` — существующим путём, который сам выбирает ветку (`create-attempt`/`complete`/`abandoned`, `service.ts:1142-1345`).
- **Повторяемость:** второй прогон не создаёт второй работы: `advanceIntent` — CAS из наблюдённого состояния (`store.ts:233-254`), `settleAttempt` — `settled_at IS NULL` (`:428-453`), терминальный intent отвечает записанным исходом (`service.ts:1109`).
- **Почему рипер не на таймере:** аренда попытки **никем не продлевается** (шаг 4 это назвал: «`attemptLeaseMs` ничего не истекает — это durable-штамп»). Периодический отзыв по часам убивал бы здоровую долгую работу; отзыв на активации безопасен, потому что ни один рантайм к этим попыткам не привязан.

### 4.2. Детектор застреваний (E-47, периодика)

- **Что считает:** попытка живёт (состояние активное), а её последняя активность `lastActivityAt = lastEventAt ?? createdAt` старше `stallAfterMs` ⇒ `StallFinding` с причиной `attempt-stalled`.
- **Что делает:** переводит задачу в `needs-attention` переходом графа (`graph.get(taskId)` за свежей ревизией → `graph.transition({to:'needs-attention', expectedRevision, meta})`). **Дедуп даёт проверка вызывающего, а не таблица переходов:** продакшн-порт `BeadsTaskGraphAdapter.transition` (`beads-adapter/src/adapter.ts:584-620`) `TASK_TRANSITIONS` не читает и повторный переход в тот же статус **разрешает** (его гварды — ревизия и `--if-status`); поэтому «уже там» определяется свежим `graph.get` (исход `already`), а конкурентный случай закрывает ревизионный CAS (`STALE_REVISION`). **Уточнено независимой фальсификацией 2026-10-04** (первая редакция называла дедупом свойство графа — опровергнуто пробой, `.tmp/step5/falsify/VERDICT.md` §2).
- **Чего не делает:** не вызывает модель (0 вызовов порта), не тратит бюджет попыток, не отзывает попытку, не печатает строку на каждый тик — диагностика только на **переход** (событие, не тик).
- **Порог:** `MyWorkApplicationOptions.stallAfterMs`, дефолт `DEFAULT_STALL_AFTER_MS = 30 * 60 * 1000` (§5, решение 5).

### 4.3. Счётчик позднего отказа (E-49)

- Счётчик живёт в замыкании `createClaimSaga` рядом с единственной точкой отказа (`execution/src/service.ts:522-528`); наружу — read-only `ClaimSaga.refusals(): { staleFence: number; since: number }`.
- В `audit_events` счётчик **не пишет** и audit-строку не создаёт: отказ возвращается до `record(...)` (`:1056-1074`) — это и есть проверяемое свойство.
- Rate-limit: значение копится целым числом, сброса по таймеру нет (окно/порог flush никем не заданы — третий канал запрещён решением `D16`). Это названо остатком в §14.

### 4.4. Композиция (врезка)

- `app.ts` создаёт эскалатор застреваний и источник наблюдений **внутри** блока `phase==='active'` (там уже есть и store, и граф), а `safetyForward.reconcile` вызывает: safety-reconcile арминга → прогон детектора. Ничего не бросается наружу: отказ становится счётчиком.
- Наружу добавляется **одна** read-only поверхность `MyWorkApplication.stallDetection` и **одна** опция `stallAfterMs`. Форма отчёта хука `reconcile` не расширяется (пины `tests/controller-reconcile-order.test.mjs:154,290` — `deepEqual` двух полей).
- `scheduler-arming.ts`, `admission-routing.ts`, `instance-binding.ts`, `team-state.ts`, `agent-liveness.ts`, `storage/**` — **не правятся**.
- **Предусловие периодики (названо фальсификацией 2026-10-04):** детектор живёт только пока планировщик `armed` и его таймер не ушёл в `retire`. `arm()` не зовёт `start()` при неполных источниках (`scheduler-arming.ts:226-236`), а пять подряд отказов **state-порта** гасят таймер навсегда (`scheduler/src/service.ts:57-61,381-384,402-407`) — тогда `safetyRuns` замирает, и детектор молчит. Отказ самого детектора таймер не гасит (проба: `safetyFailures` растёт, `consecutiveFailures` = 0). Наблюдаемость предусловия — счётчик `runs` в `stallDetection`; сам `retire` остаётся остатком R-62.

### 4.5. Исполнимое прочтение неисполнимых пунктов канона

| Канон | Что вместо |
|---|---|
| `E-46` Files = `execution/src/reconcile.ts` + `runtime-root.ts` | `reconcile.ts` + **`app.ts:986`** (шов хука); `runtime-root.ts` не правится |
| `E-47` Files = `stall.ts` + `contracts/board.ts` + `runtime-root.ts` | `stall.ts` + `contracts/board.ts` + `tests/board.test.mjs` (пин) + `app.ts` (врезка в safety-тик) |
| `E-48` (не входит) | вынесен отдельным шагом; в реестр записывается дефект «продьюсер расхода попыток не существует» |
| `E-49` Files = `service.ts` + `runtime-root.ts` | `service.ts` + поверхность приложения (`app.ts`); `runtime-root.ts` без `ctx` и без счётчиков |
| `E-47` «Modify runtime-root.ts (запуск по расписанию)» | safety-тик планировщика через `app.ts:660-664` |

---

## 5. Решения владельца (один батч-вопрос 2026-10-04; все — рекомендованный вариант)

| № | Решение | Реализовано в |
|---|---|---|
| 1 | Объём шага: **`E-46` + `E-47` + `E-49`**; `E-48` выносится (его продьюсера нет) | §4.1, §4.2, §4.3 |
| 2 | Рипер: **отозвать и эскалировать, без автоперезапуска**; неизвестная живость ⇒ не трогаем | §4.1 |
| 3 | Дедуп эскалации: **проверка вызывающего** (свежий `graph.get` ⇒ исход `already`) при ревизионном CAS перехода; без новых таблиц, типов аудита и миграций | §4.2 |
| 4 | Каталог: **добавить `attempt-stalled`** в `contracts`, аддитивно, в конец; пин правится осознанно | §3, §10.1 |
| 5 | Порог: **опция `MyWorkApplicationOptions.stallAfterMs`**, дефолт 30 мин | §4.2, §10.4 |
| 6 | **R-61** закрывается записью в отчёте: словарь исходов шага 4 не меняется, `routed` ≠ «работа началась» | §11 (критерий 12) |

---

## 6. Типизированные исходы

| Исход | Где | Смысл |
|---|---|---|
| `recovered` / `revoked` / `skipped` / `refused` | `RecoveryEntry.action` | одна запись на каждую рассмотренную сагу/попытку; `skipped` — «неизвестная живость», `refused` — типизированный отказ саги |
| `escalated` / `already` / `refused` / `unavailable` | `StallEscalationOutcome.outcome` | `already` — задача уже в `needs-attention` (дедуп работает), `refused` — отказ графа с кодом, `unavailable` — граф не разрешился |
| `{operations, leases}` | хук `reconcile` приложения | **единственная** форма, которую видит lifecycle; `entries`/`attention`/исходы остаются внутри |

---

## 7. Идемпотентность (доказательство, а не обещание)

1. **Рипер:** `settleAttempt` пишет только при `settled_at IS NULL`; повторный прогон видит живых попыток меньше и не создаёт второй эскалации, потому что задача уже в `needs-attention` (§7.3).
2. **Открытые саги:** `advanceIntent` — CAS из наблюдённого состояния; терминальный intent отвечает записанным исходом.
3. **Эскалация:** переход идёт с `expectedRevision`, поэтому конкурентная запись отвергается (`STALE_REVISION`); «уже в `needs-attention`» определяется **предварительным чтением** (`graph.get` ⇒ `already`), потому что адаптер повторный переход в тот же статус допускает (см. §4.2). Второго **эффекта** не возникает; второе **обращение** к графу возможно только если состояние изменилось между чтением и переходом, и тогда его отвергнет ревизия.
4. **Детектор:** чистая функция; повторный прогон на том же входе даёт тот же список, а переход — не даёт.

---

## 8. Контейнмент (что не может произойти)

1. **Ни одной сессии и ни одного модельного вызова:** детектор и рипер работают с графом, сторами и часами; `createWorker` в продакшне не скомпонован (шаг 4, ограничение 7).
2. **Ни одной новой аллокации миграции** ⇒ три пина класса R-57/R-63 (`scripts/smoke.mjs:182-190`, `tests/app-store.test.mjs:101-102`, `tests/instance-migration.test.mjs:349-352`) не правятся.
3. **Слот задачи не остаётся занятым** после рипера: освобождение возможно только через `settled_at`, и рипер идёт ровно двумя путями — `revoke` (открытая сага) и `settle(to:'timed-out')` (терминальная сага, §4.1); третьего пути в дереве нет, и оба пишут `settled_at` через один и тот же `settleAttempt`.
4. **Живой профиль не монтируется:** все проверки — изолированный `$DSH_HOME` (`tests/lib/tmp-home.mjs`), `scripts/smoke.mjs`, `scripts/verify-profile.mjs` не запускается.
5. **Планировщик и адмиссия не ослабляются:** закрытый гейт `admitting` по-прежнему читается первым; детектор не отменяет и не создаёт решений планировщика.
6. **`needs-attention` не создаётся автоматом при живом прогрессе:** отрицательный контроль — свежая попытка и попытка с событием после порога.

---

## 9. Радиус поражения и пины

| Пин | Файл:строка | Что с ним |
|---|---|---|
| `NEEDS_ATTENTION_REASONS.length === 7` + `deepEqual` списка | `tests/board.test.mjs:603`, `:604-612` | **правится в этом шаге** (7→8, значение в конец) — Lead |
| Счётчик всех строк stderr арминга | `tests/scheduler-arming.test.mjs:586-642` | не ломается: строка детектора печатается только на **переход**, а в том тесте переходов нет |
| Формат строки reconcile | `scripts/smoke.mjs:271-274` | не меняется: детектор печатает **свою** строку с другим префиксом (уходит в семейство `other`) |
| Семейства `mount/reconcile/stop/scheduler` ровно 1 | `scripts/smoke.mjs:243-262` | не ломается: новый префикс семейств не задевает |
| Границы `packages/execution/src/**` | `tests/boundaries.test.mjs:504-553,564` | соблюдаются: только `./*`, `contracts|core|evidence|storage` (storage — `import type`), `node:crypto`; **никакого `node:timers/events/assert`** |
| Форма отчёта `reconcile` | `tests/controller-reconcile-order.test.mjs:154,290`; `tests/controller-heartbeat.test.mjs:168-172` | не расширяется: ровно `{operations, leases}` |
| Зависимости шага 3–4 | `SchedulerArming*`, `AdmissionRouting*`, `InstanceBindingStore`, `MyWorkStore.read` | добавляются аддитивно либо не трогаются вовсе |
| `AUDIT_EVENT_TYPES` (16) | `tests/evidence.test.mjs:410` | не меняется: новых типов аудита шаг не вводит |

---

## 10. Замороженные интерфейсы

### 10.1. `packages/execution/src/reconcile.ts` (новый, W-RECON)

```ts
/** §49: what one recovery pass decided about one saga or attempt. */
export interface RecoveryEntry {
  readonly kind: 'claim' | 'attempt'
  readonly operationId: string
  readonly taskId: string
  readonly action: 'recovered' | 'revoked' | 'skipped' | 'refused'
  readonly why: string
}
/** A task a recovery pass wants a human to look at (never a new attempt). */
export interface RecoveryAttention {
  readonly taskId: string
  readonly operationId: string
  readonly attemptId?: string
  readonly reason: 'lease-lost-without-successor'
  readonly detail: string
}
export interface RecoveryOutcome {
  readonly operations: number          // саги, доведённые за этот проход
  readonly leases: number              // попытки, отозванные за этот проход
  readonly entries: readonly RecoveryEntry[]
  readonly attention: readonly RecoveryAttention[]
}
export interface ReconcilerDeps {
  readonly saga: ClaimSaga
  readonly clock: ClockPort
  readonly decidedBy?: string
  /** `true` — жив, `false` — мёртв, `undefined` — неизвестно ⇒ не трогать. */
  readonly liveness?: (agentId: string) => boolean | undefined
  /** Current controller epoch; absent means the pass cannot authorize a settlement (§4.1 путь 2). */
  readonly epoch?: () => number | undefined
  readonly workspaceId?: WorkspaceId
}
export interface ClaimReconciler {
  reconcile(): Promise<RecoveryOutcome>
}
export function createReconciler(deps: ReconcilerDeps): ClaimReconciler
```

Правила: импортировать можно только `@dsh-mywork/contracts` (`ClaimRecoveryRequest`, `PlanDecision`, `ClockPort`, `WorkspaceId`, `TaskId`) и `./service.ts`; форма `{operations, leases}` повторяется **локально**, `@dsh-mywork/lease` не импортируется. Значения `ClaimRecoveryAction` берутся из `contracts/src/claim.ts` буквально, не выдумываются.

### 10.2. `packages/evidence/src/audit.ts` (аддитивно, W-EVID)

```ts
/** Last audit activity of every attempt that has one, for the stall detector (§50). */
export interface AttemptActivity { readonly attemptId: string; readonly lastEventAt: number }
export function readAttemptActivity(executor: SqlReader, workspaceId?: string): readonly AttemptActivity[]
```

Один запрос: `SELECT attempt_id, MAX(occurred_at) AS last_event_at FROM audit_events WHERE attempt_id IS NOT NULL [AND workspace_id = ?] GROUP BY attempt_id`. `SqlReader` — существующий тип storage (`@dsh-mywork/storage`, импорт типа разрешён). Существующие `appendAuditEntry`/`readAuditLog` не меняются.

### 10.3. `packages/execution/src/stall.ts` (новый, W-STALL)

```ts
export const STALL_REASON = 'attempt-stalled' as const        // должно совпасть со значением каталога
export const DEFAULT_STALL_AFTER_MS = 30 * 60 * 1000
export interface StallAttemptObservation {
  readonly attemptId: string
  readonly taskId: string
  readonly workspaceId: string
  readonly agentId: string
  readonly state: string
  readonly createdAt: number
  readonly leaseExpiresAt: number
}
export interface StallFinding {
  readonly attemptId: string
  readonly taskId: string
  readonly workspaceId: string
  readonly agentId: string
  readonly reason: typeof STALL_REASON
  readonly lastActivityAt: number
  readonly silentForMs: number
  readonly leaseExpired: boolean
}
export interface StallInput {
  readonly now: number
  readonly attempts: readonly StallAttemptObservation[]
  readonly activity: readonly AttemptActivity[]
  readonly stallAfterMs?: number
}
/** Pure: same input, same output, sorted by attemptId. Never touches a port. */
export function detectStalls(input: StallInput): readonly StallFinding[]

/** Live attempts as the detector sees them; a settled attempt is dropped. */
export function liveStallAttempts(attempts: readonly AttemptRecord[]): readonly StallAttemptObservation[]

export interface StallEscalationOutcome {
  readonly attemptId?: string
  readonly taskId: string
  readonly outcome: 'escalated' | 'already' | 'refused' | 'unavailable'
  readonly code?: string
  readonly detail: string
}
/**
 * The minimal request an escalation needs — the shape both callers share: the
 * detector's finding (mapped by `stallEscalationRequest`) and the reaper's
 * `RecoveryAttention` are structurally compatible with it, so neither caller has
 * to invent the fields the other one carries.
 */
export interface StallEscalationRequest {
  readonly taskId: string
  readonly attemptId?: string
  readonly reason: NeedsAttentionReason
  readonly detail: string
}
export function stallEscalationRequest(finding: StallFinding): StallEscalationRequest
export interface StallEscalator {
  escalate(requests: readonly StallEscalationRequest[]): Promise<readonly StallEscalationOutcome[]>
}
export function createStallEscalator(deps: {
  readonly graph: TaskGraphPort
  readonly clock: ClockPort
}): StallEscalator
```

Условие находки: `state` активное **и** `now - (lastEventAt ?? createdAt) > stallAfterMs` (строго `>`). `leaseExpired = leaseExpiresAt <= now` — **поле отчёта**, не условие. Эскалатор читает `graph.get(taskId)` за свежей ревизией, затем `graph.transition({to:'needs-attention', expectedRevision, meta})`; `meta` несёт `{ reason: 'attempt-stalled', detail, attemptId }`. Код причины берётся из закрытого каталога, а не литералом в двух местах.

### 10.4. `packages/execution/src/service.ts` и `packages/controller/src/app.ts` (аддитивно, W-LATE / W-LIFE)

```ts
// service.ts — аддитивно к ClaimSaga
/** Late refusals since this saga was composed: a metric, never an audit entry (§50). */
refusals(): { readonly staleFence: number; readonly since: number }
```

```ts
// app.ts — аддитивно к MyWorkApplicationOptions / MyWorkApplication
readonly stallAfterMs?: number                      // опция, дефолт DEFAULT_STALL_AFTER_MS
readonly stallDetection: StallDetectionSnapshot     // read-only поверхность
export interface StallDetectionSnapshot {
  readonly runs: number
  readonly findings: number
  readonly escalated: number
  readonly already: number
  readonly refused: number
  /** The graph could not be resolved at all (no `taskgraph` adapter mounted) — a deployment fact, not a fault. */
  readonly unavailable: number
  /** Only unexpected throws; a typed refusal is `refused`, a missing adapter is `unavailable`. */
  readonly failures: number
  readonly lastError?: string
}
```

Хук `reconcile` приложения возвращает **ровно** `{operations, leases}`; эскалации рипера применяются тем же эскалатором, что и находки детектора, до возврата отчёта.

### 10.5. Тест-файлы (по одному writer'у на файл)

| Файл | Слот | Предмет |
|---|---|---|
| `tests/recovery-scenarios.test.mjs` | W-RECON | восемь сценариев §49 на реальной саге: claim без Attempt; Attempt без runtime; истёкшая аренда (часы вперёд); failover по epoch; недоступность графа; недоступность Board; Memory по explicit degraded policy; идемпотентность повторного прогона |
| `tests/audit-activity.test.mjs` | W-EVID | `readAttemptActivity`: MAX по попытке, изоляция по workspace, пустой журнал, отсутствие двойного учёта |
| `tests/stall-detection.test.mjs` | W-STALL | детектор: находка; причина из каталога; каталог вырос ровно на 1; 0 обращений к модельному порту (с положительным контролем фейка); бюджет не тронут; свежая попытка не эскалируется; повторный прогон не даёт второго перехода |
| `tests/late-refusal-observability.test.mjs` | W-LATE | `STALE_FENCE` растит счётчик; `audit_events` не растёт (точное число до/после + позитивный контроль); 1000 отказов не дают 1000 записей |
| `tests/recovery-composition.test.mjs` | W-LIFE | приложение: активация отзывает истёкшую аренду и **освобождает слот**; задача доходит до `needs-attention`; повторная активация идемпотентна; safety-тик поднимает находку и эскалирует; недоступный граф не роняет тик (`unavailable` растёт, `failures` — нет, таймер жив) |

### 10.6. Карта владения (заморожена до спавна)

| Слот | Файлы (единственный писатель) |
|---|---|
| **Lead** | `packages/contracts/src/board.ts` (+`attempt-stalled`), `tests/board.test.mjs` (пин 7→8), `packages/execution/src/index.ts`, `packages/evidence/src/index.ts` (barrel-экспорт), скелеты модулей, `.work/**` этого шага, прогоны гейтов, мутационные проверки |
| **W-RECON** | `packages/execution/src/reconcile.ts`, `tests/recovery-scenarios.test.mjs` |
| **W-EVID** | `packages/evidence/src/audit.ts`, `tests/audit-activity.test.mjs` |
| **W-STALL** | `packages/execution/src/stall.ts`, `tests/stall-detection.test.mjs` |
| **W-LATE** | `packages/execution/src/service.ts`, `tests/late-refusal-observability.test.mjs` |
| **W-LIFE** | `packages/controller/src/app.ts`, `tests/recovery-composition.test.mjs` |
| **Reviewer / верификатор дельты** | `.tmp/recovery-review/**`, `.tmp/recovery-delta/**` (read-only по дереву) |

Скелетный барьер (Lead, до спавна): минимальные тела с замороженными сигнатурами в трёх новых файлах + добавка `attempt-stalled` + правка пина + barrel-экспорты + пересборка `contracts`/`evidence`/`execution`, чтобы каждый писатель мог прогонять свои тесты сразу. Скелеты принадлежат писателям и заменяются целиком.

---

## 11. Критерии приёмки шага 5 (проверяются по одному, по исходнику)

1. **Рипер видит часы и освобождает слот — обоими путями.** После `reconcile` живая попытка с `leaseExpiresAt <= now` имеет `settled_at IS NOT NULL` (сырой `SELECT`) и уходит из `liveAttempts()`, **и** для открытой саги (`revoke`), **и** для терминальной (`settle`/`timed-out`); число живых попыток задачи уменьшилось, а повторная вставка живой попытки той же задачи снова проходит.
2. **Эскалация называет причину из каталога.** Задача-жертва оказывается в `needs-attention`; причина рипера — `lease-lost-without-successor`, детектора — `attempt-stalled`; обе взяты из `NEEDS_ATTENTION_REASONS`.
3. **Автоперезапуска нет.** Число строк `attempt` для задачи после прохода не растёт; новая попытка не создаётся.
4. **Неизвестная живость не трогает попытку.** `liveness → undefined` даёт `skipped`/`liveness-unknown` и не меняет ни `settled_at`, ни состояние задачи.
5. **Идемпотентность рипера.** Второй прогон на том же состоянии даёт `operations 0 / leases 0` (или `already`), состояние графа не двигается, второй эскалации нет.
6. **Детектор — чистая функция.** Одинаковый вход ⇒ одинаковый выход; сортировка по `attemptId`; `now` и `stallAfterMs` — только из входа.
7. **Детектор дешёв и не тратит бюджет.** Фейк модельного порта фиксирует **0** вызовов (при положительном контроле: тот же фейк умеет записать вызов), счётчик бюджета попыток не меняется.
8. **Свежесть защищена.** Попытка с `lastActivityAt` внутри окна **и** попытка с событием после порога не дают находок; порог берётся из опции.
9. **Дедуп наблюдаем.** Второй прогон эскалатора по той же задаче даёт `already`, а не второй переход; в графе ровно одно состояние `needs-attention`.
10. **Каталог расширен аддитивно.** `attempt-stalled` — последний элемент; прежние 7 значений и их порядок не изменились; пин `tests/board.test.mjs` обновлён осознанно (7→8).
11. **Отчёт хука не расширен.** `deepEqual(reconcileReport, {operations, leases})` проходит; в отчёте нет `entries`/`attention`; `leases` в `tests/controller-heartbeat.test.mjs` по-прежнему 1 в своём сценарии.
12. **R-61 отработан записью.** Отчёт шага называет, что `routed ≠ «работа началась»`, и что словарь исходов шага 4 не менялся; в реестре есть закрывающая запись.
13. **Счётчик E-49 не пишет в журнал.** `SELECT count(*) FROM audit_events` до/после 1000 отказов не меняется (точные два числа), позитивный контроль — авторизованный `settle` добавляет строку; счётчик равен числу отказов.
14. **Радиус поражения ограничен.** `packages/contracts/**` — только аддитивная правка каталога; `packages/storage/**`, `scheduler-arming.ts`, `admission-routing.ts` не тронуты; новой аллокации миграции нет (три пина R-57/R-63 зелёные); модельных вызовов и сессий нет.
15. **Диагностика не сломала пины.** `smoke` — `smoke: all steps passed`; `tests/scheduler-arming.test.mjs` зелёный; строка детектора появляется только на переход.

---

## 12. Мутационные проверки (по одной на гвард/инвариант)

| Гвард | Мутация | Ожидание |
|---|---|---|
| Часы рипера | убрать сравнение `leaseExpiresAt <= now` | красный критерий 1 |
| Освобождение слота | убрать вызов саги, оставить только эскалацию | красный критерий 1 (слот держится) |
| «unknown ≠ zero» | считать `undefined` за «мёртв» | красный критерий 4 |
| Дедуп | убрать `expectedRevision` из перехода | красный критерий 9 |
| Порог | игнорировать `stallAfterMs` (взять 0) | красный критерий 8 |
| Дешевизна детектора | добавить чтение модельного порта | красный критерий 7 |
| Каталог | оставить union без массива причин | красный критерий 10 |
| Строгость счётчика | писать audit-строку на отказ | красный критерий 13 |
| Вакуумность (контроль) | эскалатор, не делающий перехода | красный позитивный якорь `tests/recovery-composition.test.mjs` |

Процедура — как в шагах 3–4: копия в `.tmp/step5/mutations/`, по одной мутации, фиксация `exit`/`N-M`/имени красного теста, восстановление байт-в-байт (SHA256 + побайтовое сравнение), повторный зелёный; инертные и частичные мутации называются явно.

---

## 13. Гейты, бюджет, окружение

| Команда | Ожидание |
|---|---|
| `corepack pnpm -r run typecheck` | exit 0, все пакеты |
| `corepack pnpm -r run build` | exit 0; фиксировать размер/SHA256 `packages/controller/lib/index.js` |
| `node scripts/smoke.mjs` | `smoke: all steps passed` |
| `node scripts/run-tests.mjs "tests/**/*.test.mjs"` | baseline **1236/1236** + тесты шага |
| `node scripts/check-plan-citations.mjs --dsh-checkout C:\Reposit\deepseek-harness\deepseek-harness` | `PASS (scope=full)` |
| `node scripts/run-counter.mjs --self-check` | 12 проверок, 0 провалов, 0 пропусков |
| `node --test --test-isolation=none "tests/<файл>.test.mjs"` | точечные наборы писателей |
| `git status --short -- packages/storage packages/contracts` | только аддитивная правка `board.ts` |

Прогон полного набора и мутации **не пересекаются во времени**; подмена `packages/*/lib/**` во время прогона запрещена; сборки пакетов сериализуются `scripts/with-build-lock.mjs`. Тесты читают **собранные** `lib/index.js`, поэтому после правки исходников обязательна пересборка.

---

## 14. Риски и что осталось непроверенным

1. **Детектор живёт на safety-тике планировщика.** Если таймер самовыключится (предел 5 отказов), детектор замолчит вместе с ним, а причину снимок не называет — это **R-62**, вне объёма шага. Кандидат в реестр: «детектор застревания не имеет собственной живости». Цена альтернативы (своя подсистема) — новый таймер, публичный union подсистем и два пина, поэтому выбран safety-тик.
2. **Периодического отзыва истёкших аренд нет.** Аренда попытки никем не продлевается, поэтому таймерный отзыв убивал бы здоровую долгую работу; отзыв только на активации. Это названная граница, а не забытый случай.
3. **Сигнал «тишины» — журнальные вехи, не heartbeat.** Продюсеров §16.2 нет (шаг 3, инвентарь), поэтому «активность» попытки — `MAX(occurred_at)` по `audit_events`, а при отсутствии событий — `created_at`. Попытка, которая долго работает и не пишет вех, будет эскалирована — это осознанный fail-closed выбор.
4. **Счётчик E-49 внутренний.** Наружный канал (`productTelemetry`, D16) в живом профиле не смонтирован, `emitProductEvent` не имеет продакшн-вызовов; третий канал запрещён решением. Окно flush никем не задано.
5. **§49 не читался целиком ни одним скаутом** (ограничение переносится из канона `21-STEPS-execution.md:1163`): восемь сценариев взяты из карточки `MW-031.md:17`. Сценарий (ж) Memory исполним только как проверка политики: фабрика памяти не скомпонована ни в `controller`, ни в `execution`.
6. **Живой профиль не монтировался** — «в живом развёртывании детектор что-то найдёт» не проверялось и не утверждается.
7. **`E-48` вынесен с дефектом:** продьюсера расхода бюджета попыток нет; `budgetVerdict` по контракту даёт deferral. Кандидат в реестр.
8. **Дедуп эскалации держится вызывающим, а не адаптером** (фальсификация §2): реальный Beads-адаптер повторный переход в тот же статус допускает, а отказ `bd` маппится в `ADAPTER_UNAVAILABLE` и **неотличим** от аварии бэкенда. Второго *эффекта* не возникает (ревизионный CAS + предварительное чтение), но «идемпотентность на уровне порта» не заявляется.
9. **Индекса по `attempt_id` в `audit_events` нет** (`evidence/src/schema.ts:90` — индекс только `(workspace_id, position)`): чтение активности — полный скан на каждом тике. Добавление индекса — миграция, то есть срабатывание R-63 и правка трёх пинов; шаг этого не делает осознанно.
10. **Предусловие периодики названо, но не устранено** (§4.4): незавооружённый планировщик и `retire` после пяти отказов state-порта делают детектор молчащим; наблюдаемо через `stallDetection.runs`, возврата нет до супервизора/R-62.
11. **`packages/storage/**` в дереве грязный от слайса шага 1** (R-56, mtime 2026-10-03 15:56), а не от шага 5: критерий 14 читается как «шаг 5 не писал в storage», и это подтверждается mtime и `git status`.
12. **Восстановление попытки прежней эпохи идёт через предъявление её же эпохи** (§4.1, отступление про эпоху): `settle` требует равенства эпох, поэтому проход подставляет эпоху попытки в `meta`. Это работает и покрыто тестом, но честная семантика («действует текущая эпоха, аренда истекла») требует recovery-операции уровня саги; кандидат в реестр. Число тестов сценариев — **9**, а не 8 из пина `21-STEPS-execution.md:170`: сценарий (i) массового пути добавлен правкой по фальсификации.
