# Остаток T05-C: cache accounting, wall time, provider concurrency и task budget

## 1. Основание и результат

База анализа — `e711e03`, исходный [план Stage5](H:/Repo/DSH-MyWork/.work/plan-v0.3/24-STAGE5-CONTINUATION-2026-11-02.md), план 26, evidence предыдущего среза и код MyWork/DSH rc.5.

Подтверждены четыре разрыва:

- DSH нормализует `inputTokens` как **вход без кэша**, а текущий charge складывает только input и output. Cache buckets сохраняются, но не входят в token charge и цену.
- `reserved_at → settled_at` не измеряет отдельный вызов: включает ожидание, объединяет retries и остаётся незавершённым после сбоя.
- `reserved` означает финансовое обязательство, поэтому число таких строк нельзя использовать как provider concurrency.
- Production-кандидаты не получают `SchedulerWorkBudget`. Даже новая задача при token/cost ceiling отказывается как `limit-unverifiable`; добавление одного consumption без pending charge этого не исправит.

Сохранить существующую книгу запросов как authority. Task/workspace budgets получать из неё проекцией; второй накопительный счётчик не вводить.

Принятые решения: wall time только учитывать; concurrency ограничивать по provider с ожиданием; перед claim выполнять preflight по расходу, а резерв каждого модельного запроса оставлять обязательным.

## 2. Контракты и совместимость

- Расширить `ModelRate` необязательными `cacheReadPerToken` и `cacheWritePerToken`. Валидировать их тем же способом, что существующие ставки. Единицу стоимости сохранить.
- Добавить `Config.providerConcurrency?: Readonly<Record<string, number>>`: ключ — фактический provider ID, значение — положительное безопасное целое. Отсутствующая запись означает отсутствие ограничения с явным статусом в diagnostics; числовой default не вводить.
- Расширить поверхность `ModelRequestLedger` операциями жизненного цикла вызовов и пакетного чтения budget projection. Сохранить существующие методы и ключ `session:turn:step`.
- Подключить штатный `llm/stream` через структурный Host-контракт. `agent/pre-step` продолжает выполнять admission/reservation, `session/event` — settlement по usage.
- Добавить только миграции в хвост allocator. Frozen DDL, старые номера и declaration revisions не менять.

Ограничение concurrency распространяется на MyWork-вызовы данного controller/deployment, включая reviewer и subagents. Оно не является общей квотой аккаунта провайдера.

## 3. Реализация четырьмя проверяемыми срезами

### A. Cache charge semantics

Изменить общую нормализацию usage и ценообразование в бюджетном core; использовать их в книге запросов и существующем budget-meter bridge.

- Billable tokens: `uncached input + cache read + cache write + output`. `reasoningTokens` повторно не добавлять.
- Проверять безопасные неотрицательные целые, переполнение и согласованность `totalTokens` с известными buckets.
- Валидный aggregate total позволяет знать общий token charge при неизвестном split. Недостающий bucket восстанавливать только однозначным вычитанием; отсутствие поля само по себе не означает ноль. Противоречивые данные дают `unknown`.
- Цена — сумма четырёх buckets по их ставкам. Неизвестный существенный bucket или отсутствующая ставка оставляют цену неизвестной. Для доказанного нулевого bucket ставка не требуется.
- Reservation bound считать по максимальной применимой ставке и существующему retry envelope. Если верхнюю границу нельзя установить, денежный ceiling отказывает; token-only policy продолжает работать.
- Сохранить принятую семантику: каждый новый usage-report тарифицируется собственной дельтой; replay ничего не добавляет; изменение rate/route не переоценивает предыдущие отчёты.
- Разделить неизвестность общего token charge и cache-aware стоимости: известный total не делает известной цену.

Миграция должна различать прежнюю и новую семантику строк. Старые значения сохранить как evidence. Legacy charge, полноту которого нельзя доказать сохранёнными данными, возвращать для точных лимитов как `unknown`; историческую цену по сегодняшним ставкам не восстанавливать.

### B. Жизненный цикл вызовов и wall time

Расширить существующую книгу зависимым журналом `model_request_call`, без собственного token/cost balance.

- Один вызов — `(request_key, call ordinal)`. Хранить фактическую route, время постановки в очередь, dispatch и завершения, outcome и состояние `queued|active|closed|unknown`.
- Координаты шага получать из agent hooks. Перед dispatch сверять их с durable reservation; process-local map использовать только для корреляции. MyWork-вызов без подтверждённой reservation до provider не допускать.
- В `llm/stream` измерять интервал исполнения downstream stream. Queue wait хранить отдельно; tools, human wait и время между retries в call wall time не включать.
- Завершать запись в `finally`, идемпотентно по call identity. Сумма длительностей параллельных вызовов — накопленное call time, не elapsed time задачи.
- Использовать инъецированные часы. Отрицательная дельта, потерянное завершение или неизвестный момент окончания дают `unknown`, а не нулевую длительность.
- Отмену до dispatch фиксировать как `not-dispatched`: она не должна превращаться в платный retry из-за последующего `assistant/attempt`. Освобождать только доказанно неиспользованную часть reservation; возможный расход завершившихся без usage вызовов сохранять консервативно.

### C. Provider concurrency

На том же `llm/stream` boundary добавить FIFO-ожидание слота по фактическому provider.

- Проверку capacity и переход call → `active` выполнять атомарно в controller SQLite перед `next()`. Разные workspace используют общий лимит provider; разные provider независимы.
- После ожидания повторно проверить действительность владельца и budget reservation. Фактическая route должна проходить проверку стоимости; advisory route из pre-step не разрешает более дорогой dispatch.
- Отмена удаляет ожидающего из очереди. Слот освобождается после завершения downstream iterator, включая ошибку и отмену; одного abort signal недостаточно.
- Между видимыми provider retries слот освобождается. Очередь не удерживает SQLite-транзакцию.
- При reload закрывать admission очереди и отменять ожидания. Незавершённые durable calls восстанавливать до разрешения новых вызовов.
- Recovery подключить к существующим activation/safety passes. Подтверждённое завершение или quiescence освобождает слот; неопределённый исход остаётся `unknown` и консервативно занимает capacity. Смена epoch или истечение TTL сами по себе завершение не доказывают.

Diagnostics расширить показателями configured/enforced, active/queued/unknown, peak concurrency и wall-time completeness. HTTP/CLI aggregation оставить T17.

### D. Task-scope projection и candidate preflight

В scheduler projection пакетно дополнять worker и review candidates бюджетом из одного чтения controller store.

- Группировать расход по `(workspaceId, taskId)`. Включать reservations, usage, retries, reviewer и subagent requests через общий charge calculator.
- Attempts считать из durable attempts, review loops — из действительно начатых review claims. Уже созданный reject-successor повторно не списывать как новую попытку.
- Для нового attempt/run сбрасывать только step counter. Накопленные tokens/cost задачи сохранять.
- Не выводить planner calls из `plan_mutation`: изменение плана не доказывает модельный вызов. В текущей композиции без planner-runtime этот счётчик остаётся нулевым; подключение planner — вне среза.
- Admission attempt/review само не расходует tokens/cost: передавать явно известный нулевой charge для этой операции. Это не оценка будущей работы. Первый и каждый следующий model request проходят реальный estimate/reservation guard.
- Сохранить inclusive boundary существующего budget gate: preflight при точном равенстве ceiling может допустить claim, но последующий положительный model charge должен быть остановлен.
- Workspace-day для scheduler выводить из актуального UTC-окна той же книги, чтобы вчерашняя сохранённая проекция не блокировала новый день. Нечитаемое хранилище не заменять пустым бюджетом.

## 4. Проверки и критерии приёмки

Каждый срез: сначала целевые регрессии, затем минимальная реализация и профильный gate.

- **Cache:** `input=100, read=50, write=20, output=10` даёт 180 tokens; при ставках `2 / 0.2 / 4 / 3` цена равна 320. Проверить отсутствующие/нулевые buckets, aggregate-only usage, противоречия, overflow, неизвестные ставки, replay и смену тарифов.
- **Compatibility:** обновление старой БД сохраняет данные и migration identities; недоказанный legacy charge остаётся unknown после restart.
- **Wall time:** ожидание 30 ms и stream 70 ms дают раздельные значения 30/70; проверить retry, ошибку, отмену, повторное закрытие, обратный ход часов и crash без завершения.
- **Concurrency:** три вызова при cap=2 дают пик 2 и одного ожидающего; проверить несколько workspace/provider, отмену очереди, освобождение между retries, reload, stale close и неизвестный outcome.
- **Projection:** настоящий scheduler допускает новую задачу с доступным бюджетом, видит расход прежних attempts/reviewer/subagents, отказывает при неизвестном расходе и не удваивает successor. Проверить UTC rollover и отказ чтения.
- **Композиция:** fake-provider worker → review, параллельные subagents и restart подтверждают, что запрещённый вызов не дошёл до provider, а reservation, settlement и проекции согласованы.
- **Negative controls:** исключение cache bucket, обход slot acquisition и отключение task projection должны ломать соответствующие проверки.

Расширить существующие model-request/budget/budget-meter/scheduler suites; добавить отдельные lifecycle/concurrency regressions. Обновить exports, migration pins, fixtures и source-composition tests. Финальный gate — `corepack pnpm run check` после свежей сборки, затем независимое read-only review. Evidence и статусы планов 24/26 обновить только по результатам.

## 5. Границы и проверенная база

Сейчас прошли **109 профильных тестов на имеющихся сборках**. Это проверка исходной базы, не приёмка будущих изменений.

В срез не входят новый timeout, бюджет времени задачи, общий provider-account limiter, planner/optimizer runtime, T17 aggregation и переключение рабочего DSH.

Код не изменялся; свежая сборка, полный `check` и live-canary не выполнялись.  
Риск миграции: недоказанный legacy расход станет `unknown` и может остановить существующие задачи под строгим ceiling до отдельного подтверждённого reconciliation.
