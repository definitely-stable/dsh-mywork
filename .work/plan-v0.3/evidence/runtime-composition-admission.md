# Шаг 4 · Адмиссия: маршрутизация решения планировщика в §9-сагу и гейт admission — дизайн-проход (read-only)

- **Дата:** 2026-10-03. **Режим:** дизайн-проход (read-only), затем исполнение Agent Team.
- **База:** `main` HEAD `5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4` + незакоммиченные слайсы шагов 1–3 (59 грязных
  путей, `git stash list` пуст). Чекаут платформы `C:\Reposit\deepseek-harness\deepseek-harness` (DSH
  `0.2.0-rc.2`). Живой профиль `C:\Users\Dmitry\.dsh` **не монтируется**.
- **Основание:** `01-MASTER-PLAN.md` §16 (R-55/R-59 открыты), §17 (бюджет); `runtime-composition-arming.md`
  §4.4/§7/§10.2/§10.3/§12 (шаг 3, дизайн); `runtime-composition-arming-slice.md` (отчёт шага 3);
  `runtime-composition-arming-review.md` (`PASS WITH FINDINGS` → `FIXES VERIFIED`).
- **Скауты дизайн-прохода (read-only, отдельные агенты):** S-A (карта шва, кто читает `admitting`), S-B
  (входы `ClaimCommand`, вид `review`, идемпотентность), S-C (контейнмент, литеральные пины гейтов, харнессы),
  S-D (носители правила «10 прогонов в сутки»). Все четыре — read-only; ни один файл репозитория не изменён.

---

## 1. Вердикт дизайн-прохода

**Маршрутизация выполнима внутри `packages/controller/**` без правки `packages/contracts/**` и без новой
аллоцированной миграции.** Ровно один шов уже существует и не занят: сток `admit` (`app.ts:614-631`), в
замыкании которого лексически видны `saga`, `runtime`, `graph`, `clock`, `plans()`, `diagnostics`
(S-A §2). Ни один компонент сегодня не читает `admitting` на пути отправки работы — это подтверждено
исчерпывающим поиском (S-A §4), то есть вопрос шага 4 («кто обязан читать `admitting`») имеет ровно один
честный ответ: **сам сток, потому что он единственная точка, где решение становится работой**.

Три вещи, которые дизайн обязан назвать до реализации, а не после:

1. **Радиус поражения.** Маршрутизация впервые доводит решение до реального §9-claim: одна строка
   `claim_intent` + 5 строк `claim_step` + одна `attempt` со `state:'leased'` + `task_fence` + 3 artifact +
   3 audit + 3 outbox (S-B §4) и реальный эффект в графе (assignee = claimant). Модельного вызова в этом
   слайсе **нет**: `createWorker` не скомпонован ни в одном продакшн-пути (`worker.ts:494` — определение,
   вызовы только в `tests/worker-*.test.mjs`; инвентарь шага 3, `scheduler-events.ts:117-131`). То есть
   шаг исполняет **работу**, но не **модель**.
2. **Постоянный отказ.** Reaper'а попыток в продакшне нет: `leaseExpiresAt` не сравнивается с часами нигде
   (S-B §5, S-C §2), `ClaimSaga.recover()` вызывается только тестами (S-C §2), startup-reconcile только
   *считает* открытые саги (`app.ts:923-936`). Поэтому ключ операции обязан быть **устойчивым между
   тиками**, иначе каждый тик создавал бы новую сагу и переводил предыдущую попытку в `stale`
   (`service.ts:475-485`). Ответ на «что будет при постоянном отказе» — §8.
3. **Гейт — не декорация.** После `arm()` закрытие гейта (потеря лиза, отказ heartbeat) сегодня **не**
   останавливает планировщик: `disarm` есть только на остановке (`app.ts:955-957,1000`), а `isWriter()` —
   задокументированный гейт мутаций с **нулём вызовов** в `packages/**` (S-A §4). Единственная точка, где
   гейт может остановить новую работу, — этот сток.

---

## 2. Проверка зависимости (что принято до шага 4)

| Условие | Доказательство (read-only, этой сессией) |
|---|---|
| Шаг 3 исполнен и отревьюен | `evidence/runtime-composition-arming-slice.md` §5 (гейты), §10 (`PASS WITH FINDINGS` → `FIXES VERIFIED`) |
| Планировщик вооружён, стоп в существующем порядке | `app.ts:977-1002`, `scheduler-arming.ts:145,218` |
| Сток `admit` существует и только пишет в журнал | `app.ts:614-631`; `admission-journal.ts:128-136` |
| `ClaimSaga.claim` — вход в §9, сага уже собрана в корне | `execution/src/service.ts:839`; `app.ts:885` |
| Гейт собран: `openHold`, `resumeAdmission`, поверхности | `app.ts:941-944,1039-1048`; `planner/src/store.ts:596`; `lease/src/lifecycle.ts:261` |
| Никто не читает `admitting` на пути работы | исчерпывающий поиск S-A §4 (29 совпадений, все — определения/трассы/`isWriter` без вызовов) |
| `packages/contracts/**` не тронут слайсами 1–3 | `git status --short -- packages/contracts` → 0 строк |
| Бюджет кампании | `node scripts/run-counter.mjs status` → `прогон 2/10 за сутки, 2 за этап`; этап не объявлен |

---

## 3. Карта шва (куда встаёт маршрутизация)

| Место | Что там сейчас | Что делает шаг 4 |
|---|---|---|
| `app.ts:623` `journalAdmit = admissionJournal.admit` | журнал решений (кольцо 64) | **остаётся как есть** — решения по-прежнему наблюдаемы |
| `app.ts:624-631` `admit: SchedulerAdmitPort` | пишет журнал + одну строку stderr при `diagnostics` | вызывает маршрутизатор **перед** журналом: гейт → минтинг → `saga.claim` → запись исхода |
| `app.ts:978` `createScheduler({ state, admit, … })` | тик отправляет решения в сток | не меняется: сток остаётся `SchedulerAdmitPort` |
| `app.ts:885` `saga = createClaimSaga({ store: controller, graph, clock })` | сага создаётся при открытии БД | маршрутизатор получает **ленивый** доступ `() => saga` (в пассивном контроллере саги нет) |
| `app.ts:941-944` хук `admissionHold` | читает durable-строку при активации | не меняется; гейт на пути работы — `admitting` |
| `app.ts:807-809` `admitting` | `runtime?.admitting ?? false` | маршрутизатор получает `() => runtime?.admitting ?? false` |
| `runtime-root.ts:179,392` `info().epoch` | эпоха лиза | попадает в `OperationMeta.controllerEpoch` |
| `app.ts:828-831` `admissions` / `admissionJournal` | наблюдаемость решений | **семантика не меняется** (все существующие тесты ждут только «пусто», S-A §7) |
| новый `app.admissionRouting` | — | наблюдаемость **исходов** маршрутизации (кольцо + счётчики) |
| `index.ts:232-238` (образец экспорта журнала) | экспорт `createAdmissionJournal` | экспорт `createAdmissionRouting`, `ADMISSION_ROUTING_CAPACITY`, `DEFAULT_ATTEMPT_LEASE_MS` |

**Чего в шве нет и что придётся взять из чтения:**

| Вход `ClaimCommand` | Источник (решение владельца — §16) |
|---|---|
| `taskId`, `workspaceId`, `agentId` | прямо с `SchedulerAdmission` (`scheduler.ts:507,513,517`) |
| `expectedRevision` | **свежий `graph.get(taskId).revision`** на момент маршрутизации: наблюдённая тиком ревизия до стока не доезжает — чистый планировщик её роняет (`core/src/scheduler.ts:405-420,647-658`) |
| `claimant` | `admission.agentId` (recommended) |
| `leaseMs` | новое `MyWorkApplicationOptions.attemptLeaseMs`, дефолт `DEFAULT_ATTEMPT_LEASE_MS` |
| `meta.operationId` | **детерминированная** функция решения (§7) |
| `meta.correlationId` | `scheduler-claim` (один workflow кампании расписания) |
| `meta.controllerEpoch` | `runtime.info().epoch`, если есть; иначе поле не ставится (сага запишет 0) |

---

## 4. Что именно маршрутизируется и почему решение — предложение, а не обязательство

Тик детерминированно выводит решения из состояния и **никогда не читает полезную нагрузку события**
(`scheduler/src/service.ts:5-11`). Следствия, обязательные к записи:

1. Повторное решение — норма: пока состояние не изменилось, следующий тик выведет то же самое. Поэтому
   маршрутизация обязана быть идемпотентной **по ключу решения**, а не по факту вызова (§7).
2. Обратной связи тику не нужно: он не читает исход маршрутизации. Узнаёт ли тик об отказе §9? **Нет и не
   должен** — на следующем круге он читает **состояние**, а состояние отказа не изменило. Это
   подтверждается источником: `runTick` (`scheduler/src/service.ts:410-429`) читает `this.state.read()` и
   ничего больше; единственная «обратная связь» — исключение из стока, и она не про отказ саги (§8).
3. Отказ §9 — **не** деферрал и **не** второй тик: это записанный факт «решение принято, работа не
   началась», наблюдаемый через `app.admissionRouting`. Деферралы (`SchedulerDeferral`) остаются тем, чем
   были, — решениями, которых тик **не** принял (`contracts/src/scheduler.ts:527-540`); маршрутизация их
   не касается вовсе.

**Разделение словарей (названо, потому что карточка шага смешивает два уровня).** «Нет агента» и «бюджет» —
это `SchedulerSkipReason` (`no-agent`, `budget-*`): тик их **деферралит**, адмишена не возникает, и §9-сага
их не видит. §9-отказы — это `STALE_REVISION`, `TASK_CONFLICT` (`claim-lost`, `operation-id-reused`,
`claim-unfinished`, `task-already-leased`), `LEASE_LOST`, `ADAPTER_UNAVAILABLE`, `CAPABILITY_UNSUPPORTED`,
`CONTRACT_MISMATCH` и внутренние коды исполнения (`schema-missing`, `not-found`, `conflict`). Дизайн
маршрутизирует **вторые** и не выдумывает первых.

**Радиус поражения (то, что теперь может быть запущено, и при каких условиях).**

| Что | Условие |
|---|---|
| Строки саги (intent/steps/attempt/fence/audit/outbox) | полное наблюдение + вооружение (`missingSources() === []`), **смонтированный `taskgraph`-адаптер**, открытый гейт, `kind:'worker'`, решение с готовой задачей |
| Реальный эффект в графе (`claim` → assignee) | то же + адаптер реально отвечает (у `bd` это внешний процесс) |
| Заблокированный слот задачи | следствие: попытка живёт до `settle`, reaper'а нет (§8) |
| Модельный вызов / сессия агента | **не может быть запущено этим слайсом**: `createWorker` не скомпонован в продакшне; маршрутизация останавливается на `saga.claim` |
| Что-либо в живом профиле | **не может**: `taskgraph`-адаптер не является монтируемым бандлом (шаг 3, дизайн §4.4-У2: нет секции `dsh`/`bundle`, нет `cordis.patch.yml`, ни одной строки профиля), а без него `state.read()` падает и решений не возникает вовсе |

---

## 5. Гейт (ADR020): кто читает `admitting` и как доказываются оба состояния

**Решение:** гейт читает маршрутизатор — **до** любого минтинга и любого касания саги. Закрытый гейт даёт
запись `deferred` с `reason: 'admission-held'` и **ноль** durable-записей. Это же делает гейт честным при
потере лиза/отказе heartbeat в середине работы (`lease/src/lifecycle.ts:294`, `runtime-root.ts:410-415`):
новые решения перестают становиться работой.

**Оба состояния доказываются на реальном приложении** (не на модуле):

- **Закрыто.** Дом с durable-строкой `admission_hold` (`planner.holdAdmission`, тот же путь, что у
  `Planner.stage`), `app.start()` → `armed === true` (наблюдение полное), `app.admitting === false`,
  `app.admissionHold.holdId` назван. Ручной тик: `app.scheduler.kick({source:'reconcile'})` → решения есть
  (журнал), исходы — `deferred/admission-held`, и **ни одной строки** `claim_intent`/`attempt` в файле БД
  (сырой `SELECT`).
- **Открыто.** `releaseAdmission(tx, holdId, …)` **и** `app.resumeAdmission()` (второе без первого даёт
  `hold-still-open`, `runtime-root.ts:433-438`) → `app.admitting === true` → следующий тик → строка
  `claim_intent` с ожидаемым `operation_id` и `attempt-<operationId>`.

Кик вызывается вручную, потому что событийных продюсеров у девяти событий §16.2 нет (инвентарь шага 3), а
безопасный таймерный путь в тесте всё равно ждёт инъецированных часов; это то же решение, что принял шаг 3
для safety-пути.

---

## 6. Типизированные исходы маршрутизации

| Исход | Когда | Запись | Durable-эффект |
|---|---|---|---|
| `routed` | сага ответила `Result{ok:true}` | `code` отсутствует, есть `attemptId`/`fence`, когда сага их дала | строки саги + граф |
| `deferred` | гейт закрыт (`admission-held`) | `reason:'admission-held'` | нет |
| `refused` | `ADAPTER_UNAVAILABLE` (граф не отвечает/не смонтирован), `CLAIM_PATH_UNAVAILABLE` (саги нет — пассивный контроллер), `CLAIM_FAILED` (бросок внутри пути саги), либо код саги | `code` + `reason` (сообщение) | нет, кроме того, что успела записать сага (например, `intent` → `recovering`) |
| `unrouted` | `kind:'review'` — пути в этом слайсе нет | `reason:'review-path-not-composed'` | нет |

**Почему `review` — типизированный отказ, а не «тоже в сагу».** Прогон review через `ClaimSaga.claim`
некогерентен: сага двигает **задачу** (`graph.claim`, `service.ts:918`; `transition → assigned`,
`service.ts:753-759`) и создаёт `attempt` с lease/fence, что нарушает взаимоисключение живого attempt и
review (`review-queue.ts:1780-1791`). Правильный путь существует и называется —
`ReviewQueue.claimReview` (`review-queue.ts:650,1752-1800`), — но его входы (`revision` review,
`ReviewActor` с grant) на `SchedulerAdmission` отсутствуют (S-B §3). Молчаливого выбрасывания нет: исход
виден в `app.admissionRouting` и в счётчике `unrouted`.

---

## 7. Идемпотентность: ключ операции, детерминированный по решению

Порт объявлен идемпотентным по контракту (`scheduler/src/service.ts:127-142`). Идемпотентность делается
**наблюдаемой**, а не обещанной:

```
operationId = `scheduler-claim:${taskId}:r${expectedRevision}:${agentId}`
```

- Тот же ключ ⇒ второй `claim` находит терминальную сагу и отвечает её записанным исходом без единой новой
  строки (`service.ts:842-864`); незавершённую сагу он называет `TASK_CONFLICT`/`claim-unfinished`
  (`service.ts:865-872`). Второго прогона работы нет — это и есть наблюдаемый признак идемпотентности.
- Другой ключ для той же задачи ⇒ новая сага, и она **после победы в графе** переводит живую попытку в
  `stale` (`service.ts:475-485`) — единственный вызов `'stale'` в `packages/**`.
- **Почему ключ устойчив, а не «на тик»:** `operation_id` — PK (`schema.ts:89`), `attempt_id` —
  функция от него (`attempt-${operationId}`, `service.ts:488`), а попытка без `settle` держит слот задачи
  через частичный уникальный индекс `attempt_task_live_lease` (`schema.ts:135`). Ключ, меняющийся каждый
  тик, означал бы «каждый тик — новая сага + страйв предыдущей попытки»: ровно тот дефект, который §8
  обязан исключить.
- **Почему в ключе есть `agentId`:** решение с другим агентом — другое решение, и его исполнение законно.
  Цена названа: при отказе, оставившем сагу нетерминальной, смена агента создаст **вторую** сагу; их видно
  через `saga.openIntents()`, и закрывает их recovery (MW-031), а не этот слайс.
- **`expectedRevision` в ключе — предохранитель, а не украшение:** движение ревизии открывает новую
  попытку, отсутствие движения — переиспользует записанный исход.

---

## 8. Контейнмент: «сага отказывает постоянно» — ответ до реализации

| Вопрос | Ответ | Чем обеспечен |
|---|---|---|
| Роняет ли отказ саги тик? | **Нет.** Отказ — значение (`Result{ok:false}`) или перехваченный бросок; сток возвращается нормально | `runTick` (`scheduler/src/service.ts:410-429`): исключение из стока = провал тика, `consecutiveFailures += 1`, **остаток плана этого тика не отправляется** |
| Выключается ли таймер от постоянных отказов? | **Нет** — `consecutiveFailures` не растёт; таймер живёт | `:422` сбрасывает счётчик только после успешного тика; отказ, записанный в журнал, — это успех тика |
| Размножаются ли durable-строки? | **Нет:** ключ устойчив ⇒ одна сага на решение | §7; `insertIntent` ловит дубль (`store.ts:151-178`) |
| Сколько стоит один отказ | один `graph.get` + один `SELECT` intent; при `CLAIM_PATH_UNAVAILABLE` — ноль записей и ноль чтений | исход `refused` до минтинга |
| Как это видно | `app.admissionRouting.stats().byCode` + кольцо входов (последние 64) | новый модуль, capacity 64 |
| Если бросает **сам модуль маршрутизации** (ошибка в коде) | записывается `CLAIM_FAILED`/`CLAIM_PATH_UNAVAILABLE`, тик остаётся здоровым | решение владельца №5 (recommended) |
| Если сломана **композиция** (кривой `attemptLeaseMs`) | `TypeError` на создании приложения, до старта | `requireClaim`-класс: ошибка конфигурации громкая и ранняя |
| Остаточный риск, который слайс **не** закрывает | попытка, чью сагу никто не засадил, держит слот задачи: reaper'а нет, `leaseExpiresAt` не сравнивается с часами, `recover()` вызывается только тестами | названо здесь и в отчёте; закрывает MW-031 |

**Наблюдение для реестра (найдено скаутом C, вне объёма, кандидат в R-NN).** После самовыключения таймера
снимок вооружения показывает `armed: false` при `committed: true` и `reason === undefined`
(`scheduler-arming.ts:197-215`) — причину видно только в `runtime.consecutiveFailures`/`lastError`. Если
таймер однажды выключится, оператор не увидит почему.

---

## 9. Побочное решение владельца: дневной потолок прогонов снимается

Владелец (2026-10-03, эта сессия): «сделать по умолчанию количество прогонов **без ограничения**». Это
отменяет решение 2026-10-03, записанное как R-25/§17 (`10 запусков карточек в сутки`). Правки:

- `scripts/run-counter.mjs`: дневного потолка нет; `dayExhausted` всегда `false`; `remainingToday` не
  печатается; строка-носитель — **ровно как в §17 мастер-плана** («Носитель правила»): «прогон N за сутки, M за
  этап»; стоп-условие 4 остаётся в списке из пяти, но становится `manual` («дневной потолок не задан —
  проверяет человек»), по образцу условия 5 с необъявленным потолком этапа; потолок **этапа** остаётся
  объявляемым (`stage --ceiling N`).
- `--self-check`: кейс «десять записываются, одиннадцатый отказывает» заменяется на «потолка нет: 12
  записаны, отказа нет» + положительный контроль отказа переносится на потолок этапа (он уже есть).
  Два CLI-кейса в этой песочнице недостижимы (`spawnSync … EPERM` — измерено: 2 из 11 провалов, exit 1);
  они переводятся в явный **SKIP с причиной и счётчиком пропусков в итоговой строке**, а политика «класс
  ошибки → код выхода» выносится в чистую функцию и проверяется **в процессе** — тогда в песочнице
  недоказанным остаётся чужой код выхода, а не правило.
- `01-MASTER-PLAN.md` §17 (строки «День», «Этап», стоп-условия, триггеры) — приводится к новому решению;
  запись R-25 в реестре остаётся исторической, отмена фиксируется **новой строкой R-60** со ссылкой на §17.
- `.work/README.md:36`, `.work/plan-v0.3/README.md:60,68` — носители числа; первый **вне** охвата гейта
  цитат и правится только вручную.

---

## 10. Замороженные интерфейсы (исполнители обязаны следовать буквально)

### 10.1. `packages/controller/src/admission-routing.ts` (новый, W1)

```ts
/** Решения, которые кольцо маршрутизации ещё держит. */
export const ADMISSION_ROUTING_CAPACITY = 64

/** Окно аренды попытки по умолчанию (15 минут); ничего его сегодня не истекает (см. §4/§8). */
export const DEFAULT_ATTEMPT_LEASE_MS = 900_000

/** Исход одного решения. */
export type AdmissionRouteOutcome = 'routed' | 'deferred' | 'refused' | 'unrouted'

/** Коды, которые маршрутизатор ставит сам (коды саги приходят как есть). */
export const ADMISSION_ROUTING_CODES: readonly string[] = Object.freeze([
  'ADAPTER_UNAVAILABLE', 'CLAIM_PATH_UNAVAILABLE', 'CLAIM_FAILED', 'CLAIM_UNROUTED_KIND',
])

export interface AdmissionRouteEntry {
  readonly at: EpochMs
  readonly kick: SchedulerKick
  readonly kind: SchedulerWorkKind
  readonly workspaceId: WorkspaceId
  readonly taskId: TaskId
  readonly reviewId?: ReviewId
  readonly agentId: AgentId
  readonly operationId?: OperationId
  readonly outcome: AdmissionRouteOutcome
  readonly code?: string
  readonly reason: string
  readonly attemptId?: AttemptId
  readonly fence?: FenceToken
}

export interface AdmissionRoutingStats {
  readonly routed: number
  readonly deferred: number
  readonly refused: number
  readonly unrouted: number
  readonly heldByGate: number
  readonly byCode: Readonly<Record<string, number>>
  readonly retained: number
  readonly dropped: number
  readonly capacity: number
}

/** Узкий порт §9-саги: маршрутизатору нужен только `claim`. */
export interface SchedulerClaimPort {
  claim(command: ClaimCommand): Promise<Result<ClaimOutcome>>
}

export interface AdmissionRoutingDeps {
  /** Сага §9; ленивая: в пассивном контроллере её нет вовсе. */
  readonly claims: () => SchedulerClaimPort | undefined
  /** Граф задач — источник `expectedRevision`; тот же ленивый прокси, что у тика. */
  readonly graph: TaskGraphPort
  /** Открыт ли приём работы прямо сейчас (ADR020 hold, лизинг, шатдаун). */
  readonly admitting: () => boolean
  /** Эпоха контроллера, если она есть. */
  readonly epoch?: () => number | undefined
  /** Окно аренды попытки; по умолчанию {@link DEFAULT_ATTEMPT_LEASE_MS}. */
  readonly leaseMs?: number
  readonly clock: ClockPort
  readonly diagnostics?: boolean
}

export interface AdmissionRouting {
  readonly admit: SchedulerAdmitPort
  entries(): readonly AdmissionRouteEntry[]
  stats(): AdmissionRoutingStats
}

export function createAdmissionRouting(deps: AdmissionRoutingDeps): AdmissionRouting

/** Ключ операции: детерминированная функция решения (§7). */
export function schedulerClaimOperationId(input: {
  readonly taskId: TaskId
  readonly expectedRevision: number
  readonly agentId: AgentId
}): OperationId
```

Семантика (обязательна к тестам):

1. `admit(admission, plan)` асинхронна, **не бросает** ни при каком исходе решения; ошибки композиции
   (кривой `leaseMs`, отсутствующий `graph`) — `TypeError` **при создании**.
2. Порядок: `admitting()` → `kind === 'worker'` → `claims()` → `graph.get(taskId)` → минтинг → `claim` →
   запись исхода. Гейт спрашивается **первым**: закрытый гейт не делает ни чтений, ни записей.
3. `epoch()` и `diagnostics` — опциональны; `diagnostics` даёт **одну строку на исход**, не на такт, с
   префиксом, не совпадающим ни с одной из шести семейных проверок `scripts/smoke.mjs:233-262`
   (безопасный префикс: `dsh-mywork: admission routing …`).
4. Кольцо — то же по построению, что у `admission-journal.ts` (растёт с записями, не с capacity; `entries()`
   отдаёт замороженный массив в порядке от старых к новым; `stats()` — замороженный снимок).

### 10.2. Тест-файлы (по одному writer'у на файл)

| Файл | Слот | Предмет |
|---|---|---|
| `tests/admission-routing.test.mjs` | W1 | модуль: гейт, ключ операции, отказ без саги/графа, `review`, кольцо и счётчики, `TypeError` композиции, детерминизм ключа |
| `tests/admission-gate.test.mjs` | W2 | приложение: закрытый hold ⇒ ноль строк саги + `deferred`; `releaseAdmission` + `resumeAdmission` ⇒ `routed` и строки саги (сырой SQL) |
| `tests/admission-claim-idempotency.test.mjs` | W3 | приложение: та же сага дважды ⇒ один `intent`/один `attempt`; другая ревизия ⇒ новая сага + `stale` у прежней попытки |
| `tests/admission-containment.test.mjs` | W4 | приложение: сага отказывает всегда ⇒ тик здоров, таймер жив, ровно одна сага; бросок из пути саги ⇒ `CLAIM_FAILED`, тик здоров |
| `tests/run-counter-defaults.test.mjs` | W5 | «без ограничения по умолчанию»: 12 прогонов подряд без отказа, носитель без знаменателя, потолок этапа по-прежнему отказывает |

### 10.3. Карта владения (заморожена до спавна)

| Слот | Файлы (единственный писатель) |
|---|---|
| **Lead** | `packages/controller/src/app.ts`, `packages/controller/src/index.ts`, `.work/**` этого шага |
| **W1 `routing`** | `packages/controller/src/admission-routing.ts`, `tests/admission-routing.test.mjs` |
| **W2 `gate`** | `tests/admission-gate.test.mjs` |
| **W3 `idempotency`** | `tests/admission-claim-idempotency.test.mjs` |
| **W4 `containment`** | `tests/admission-containment.test.mjs` |
| **W5 `budget`** | `scripts/run-counter.mjs`, `tests/run-counter-defaults.test.mjs` |
| **Reviewer** | `.tmp/admission-review/**` (read-only по дереву) |

`packages/contracts/**` — **не меняется** (ни одного файла). `packages/storage/**` — **не меняется**. Новой
аллоцированной миграции **нет** ⇒ три пина R-57 (`scripts/smoke.mjs:182-190`, `tests/app-store.test.mjs:89-108`,
`tests/instance-migration.test.mjs:345-353`) не правятся. Диагностическая строка маршрутизации идёт из стока
или нового модуля, **не** из `scheduler-arming.ts` (его счётчик строк пришпилен точно,
`tests/scheduler-arming.test.mjs:586-643`).

---

## 11. Критерии приёмки шага 4 (проверяются по одному, по исходнику)

1. **Маршрутизация дошла до §9.** При полном наблюдении, смонтированном `taskgraph` и открытом гейте решение
   `kind:'worker'` даёт строку `claim_intent` с `operation_id`, равным `schedulerClaimOperationId(...)`, и
   строку `attempt-<operationId>`; исход в `app.admissionRouting` — `routed`.
2. **Все входы названы и взяты из источника, а не выдуманы:** `claimant`/`agentId` — с решения,
   `expectedRevision` — из `graph.get`, `leaseMs` — из конфигурации, `operationId`/`correlationId`/
   `controllerEpoch` — из минтинга (§3, §7); запись в отчёте таблицей.
3. **Идемпотентность наблюдаема.** Два тика с тем же решением ⇒ ровно одна строка `claim_intent` и ровно одна
   `attempt`; второй вызов отвечает записанным исходом (или `TASK_CONFLICT`/`claim-unfinished`), а не вторым
   прогоном; в БД это видно сырым `SELECT`.
4. **Другая ревизия — другое решение:** новый `operationId`, новая сага, прежняя живая попытка переведена в
   `stale` (`settled_at IS NOT NULL`), а не осталась живой рядом.
5. **Гейт закрыт ⇒ работы нет.** С открытым durable-hold: `app.admitting === false`, `app.admissionHold`
   называет строку, решение записано (`app.admissions` растёт), исход — `deferred`/`admission-held`, а строк
   `claim_intent`/`attempt` в файле БД — **ноль**.
6. **Гейт открывается.** После `releaseAdmission` + `resumeAdmission()`: `app.admitting === true`, следующий
   тик даёт `routed` и строки саги; до релиза `resumeAdmission()` отказывает `hold-still-open` и гейт остаётся
   закрытым.
7. **Типизированные отказы.** Без саги → `CLAIM_PATH_UNAVAILABLE`; без адаптера графа → `ADAPTER_UNAVAILABLE`;
   отказ саги (`TASK_CONFLICT`, `STALE_REVISION`) проходит **с кодом саги**; `kind:'review'` →
   `unrouted`/`review-path-not-composed`. Ни один из них не бросает и не исчезает молча.
8. **Отказ §9 не требует обратной связи тику:** тик остаётся `consecutiveFailures === 0`, таймер
   вооружён (`armed === true`), тики продолжают идти, а решение на следующем круге выводится из состояния
   заново (проверяется двумя тиками при неизменном состоянии и одним — после изменения состояния).
9. **Контейнмент.** При постоянном отказе саги за N тиков: ровно одна сага, `consecutiveFailures === 0`,
   `running === true`, счётчик отказов в `stats()` равен N, `byCode` называет код.
10. **Радиус поражения назван и ограничен:** ни одной сессии/модельного вызова; `packages/contracts/**` и
    `packages/storage/**` не изменены; три пина миграций и шесть семейных проверок `smoke.mjs` зелёные.
11. **Дневной потолок прогонов снят по умолчанию** (§9): 12 прогонов подряд без отказа, носитель — без
    знаменателя, потолок этапа по-прежнему отказывает, `--self-check` честно печатает пропуски песочницы.

---

## 12. Мутационные проверки (по одной на гвард/инвариант)

| Гвард | Мутация | Ожидание |
|---|---|---|
| Гейт читается | убрать `admitting()` из пути | красный критерий 5 |
| Ключ устойчив | добавить в ключ счётчик/`now` | красный критерий 3/9 (вторая сага) |
| Вид работы проверяется | снять guard `kind === 'worker'` | красный критерий 7 (`review`) |
| Отказ записывается | глотать `Result{ok:false}` без записи | красный критерий 7/9 (`stats()` пуст) |
| Отказ не бросает | выпустить отказ саги наружу | красный критерий 9 (`consecutiveFailures` растёт, таймер выключается) |
| Ревизия читается | подставить константу вместо `graph.get` | красный критерий 4 (supersede не наступает/наступает всегда) |
| Результат саги используется | всегда писать `routed` | красный критерий 7 |
| Композиция громкая | принять `leaseMs: 0` | красный тест `TypeError` |

Правило: мутация — на **копии** артефакта в `.tmp/`; контроллер-бандл (`packages/controller/lib/index.js`),
а не пакетный (находка ДF2 шага 3); полный прогон тестов и мутации не пересекаются во времени.

---

## 13. Гейты, бюджет, окружение

- Гейты: `corepack pnpm -r run typecheck`, `corepack pnpm -r run build`, `node scripts/smoke.mjs`,
  `node scripts/run-tests.mjs "tests/**/*.test.mjs"` (~8,5 мин, обязателен),
  `node scripts/check-plan-citations.mjs --dsh-checkout C:\Reposit\deepseek-harness\deepseek-harness`.
  Гейт — на **замороженной** финальной ревизии, хеши до/после.
- Бюджет: на момент дизайна `прогон 2/10 за сутки, 2 за этап`; этим шагом правило меняется (§9), поэтому шапка
  отчёта печатает строку без знаменателя. Потолок этапа `10·C·D`, `C = 1,0·10⁸` токенов — остаётся в плане
  как исторический замер до решения владельца; при снятии дневного потолка он не выводится из «10/сутки» и
  подлежит явному объявлению.
- Окружение: `node --test` без `--test-isolation=none` падает на `spawn EPERM`; пайп-stdio дочерних
  процессов запрещён; в `.tmp` 543 reparse-точки (21 ведёт в живое дерево) — рекурсивное удаление по
  вычисленному пути запрещено; запись в `.work/` — только файловыми инструментами.

---

## 14. Риски и что осталось непроверенным

1. **Reaper'а нет** (S-C §2): зависшая попытка держит слот задачи. Слайс это не закрывает и обязан назвать;
   триггер — MW-031 (recovery group).
2. **`expectedRevision` читается вторым обращением к графу** — окно гонки между `ready()` и `get()`
   существует и уже используется проекцией (`scheduler-state.ts:189-219`); при движении ревизии сага
   отказывает `STALE_REVISION`, что и есть корректный исход.
3. **Живой профиль не монтируется** — «маршрутизация в живом развёртывании не сработает, потому что
   `taskgraph`-адаптер не смонтирован» опирается на инвентарь шага 3 (структурный факт: нет секции
   `dsh`/`bundle`, нет `cordis.patch.yml`), а не на запуск профиля.
4. **Продюсеров §16.2 по-прежнему нет** — маршрутизация упражняется таймерным/ручным киком.
5. **`attemptLeaseMs` ничего не истекает** — значение durable-штамп `lease_expires_at`, а не таймер.

---

## 15. Открытые решения владельца — ПОЛУЧЕНЫ (один батч-вопрос 2026-10-03, все шесть — рекомендованный вариант)

| № | Вопрос | Выбор владельца |
|---|---|---|
| 1 | Куда идёт `kind:'review'` | **A** — типизированный отказ `unrouted`/`CLAIM_UNROUTED_KIND` (`review-path-not-composed`); путь review — `ReviewQueue.claimReview`, его входов на решении нет |
| 2 | Откуда `expectedRevision` | **A** — свежий `graph.get(taskId)` на маршрутизации; `packages/contracts/**` не меняется |
| 3 | Кто `claimant` | **A** — `admission.agentId` |
| 4 | Откуда `leaseMs` попытки | **A** — новое `MyWorkApplicationOptions.attemptLeaseMs`, дефолт `DEFAULT_ATTEMPT_LEASE_MS = 900_000` (15 минут) |
| 5 | Контейнмент при броске внутри пути саги | **A** — записать `CLAIM_FAILED` и продолжить; ошибки композиции — `TypeError` при создании |
| 6 | Дневной потолок прогонов | **A** — снять полностью; остаётся только объявляемый потолок этапа, носитель «прогон N за сутки, M за этап», стоп-условий по-прежнему пять (условие 4 — `manual`) |

Замороженные интерфейсы §10, критерии §11 и карта владения §10.3 после этого не менялись.

