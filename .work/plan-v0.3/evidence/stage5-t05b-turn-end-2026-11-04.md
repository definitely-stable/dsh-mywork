# Stage 5 — T05-B: причина окончания хода (2026-11-04)

Срез реализует разбор `stage5-t05b-scope-2026-11-04.md`. Открытые вопросы разбора решены так, чтобы при сомнении попытка не закрывалась (fail-closed). Решения ниже.

## Решения

1. **Где хранится turn floor.** В `AgentRuntimeHandle.turnFloor`. Handle и так сохраняется целиком в checkpoint прогона, поэтому floor переживает рестарт без новой схемы и миграции. Checkpoint без floor (записанный до среза) остаётся читаемым, но конец такого прогона — `state-unknown`. Floor = 0 по умолчанию снова принял бы старый успешный ход, поэтому этот вариант отвергнут. Floor, который не является неотрицательным целым, делает checkpoint невалидным при записи и при чтении.
2. **Что такое floor.** Это наибольший номер хода в логе сессии, открытого (`turn/start`) или закрытого (`turn/end`), прочитанный до prompt. Открытый ход тоже учитывается: если ход открыт чужим prompt'ом, его конец не принадлежит этому прогону. Если лог не читается, `start` отказывает до prompt'а: без floor ни один конец нельзя привязать к прогону, и запускать нечего.
3. **Дискриминант.** Отдельный вариант `AttemptRunStateUnknown { report: 'state-unknown', reason, … }`. `AttemptRunOutcome` и `ATTEMPT_RUN_OUTCOME_FIELDS` не менялись. `run`/`resume` возвращают объединение `AttemptRunAnswer`, поэтому компилятор нашёл все места, где исход читался как один из трёх.
4. **Маппинг.**
   - `completed` → `completed`;
   - `max-tokens`, `error`, `blocked` → `failed`, с видом и кодом в reason;
   - `aborted` → `cancelled`;
   - `interrupted`, `forked`, `unknown` → `state-unknown`;
   - нет floor, нет конца, конец не выше floor, испорченный конец → `state-unknown`.
5. **Ошибка `status`.** Раньше она давала `failed`, теперь `state-unknown`: `failed` освободил бы слот, который живой ход ещё занимает. `cancelled` остаётся только при отмене со стороны вызывающего. Отказ owner'а с кодом `cancelled` во время чтения ничего не говорит о ходе, поэтому это тоже `state-unknown`. Сбой часов, которые темпируют опрос, — тоже `state-unknown`.
6. **Воркер.** На `state-unknown` нет settlement, отчёта, чтения head и гейтов. Ответ — отказ `ADAPTER_UNAVAILABLE` с `details.reason = 'attempt-end-unknown'` (`ATTEMPT_END_UNKNOWN`) и ссылками на evidence, собранное до прогона. Попытка остаётся живой под своим lease. Отчёт не пишется: id `worker-report` один на попытку, и запись сейчас заняла бы место будущего настоящего settlement.
7. **Переход задачи.** `needs-attention` с новой причиной `attempt-end-unknown`. Она дописана в конец закрытого каталога `NEEDS_ATTENTION_REASONS`: сохранённая карточка ссылается на причину по значению, поэтому порядок прежних причин не меняется. Пин в `tests/board.test.mjs` обновлён с комментарием, подписи есть в `en` и `ru`. Эскалирует `attempt-launch` через тот же §50-эскалатор, что у reaper'а и детектора, — одна книга дедупликации на граф. Запись launch: `failed`, код `ATTEMPT_END_UNKNOWN`, без события §16.2 и без `artifactRefs`: ничего не закрыто, и review path читать нечего.
8. **`waiting-human`.** В этот срез не вошёл. Приостановка на решении человека придёт с T08 вместе с носителем решения. Дискриминант расширяется аддитивно, новым вариантом объединения.
9. **Что выходит из лога.** Адаптер отдаёт только номер хода, вид и короткий код: `error.code` для `error`, вид причины отмены для `aborted`, имя owner'а для неизвестного вида. Код ограничен `AGENT_TURN_END_DETAIL_MAX_LENGTH` (64) символами из алфавита идентификатора. Текст сообщения об ошибке (`LlmFailure.message`) не выходит никогда. Тест проверяет это на сообщении с `sk_live_…`.

## Что изменено

- **`contracts/agent-runtime.ts`:**
  - `AgentTurnEndKind`, `AGENT_TURN_END_KINDS`, `isAgentTurnEndKind`, `AGENT_TURN_END_DETAIL_MAX_LENGTH`, `AgentTurnEnd`;
  - `AgentRuntimeHandle.turnFloor?`;
  - `AgentRuntimeStatus.lastTurnEnd?`: только при `running === false`; отсутствие значит «не наблюдали».
- **`contracts/attempt-run.ts`:** `ATTEMPT_RUN_STATE_UNKNOWN`, `AttemptRunStateUnknown`, `ATTEMPT_RUN_STATE_UNKNOWN_FIELDS`, `AttemptRunAnswer`, `isAttemptRunStateUnknown`. `run`/`resume` возвращают `AttemptRunAnswer`.
- **`contracts/board.ts`:** причина `attempt-end-unknown`.
- **`controller/dsh-session.ts`:**
  - `sessionTurnFloor` и `lastTurnEndOf`, обе экспортированы;
  - `start` читает floor через `inspect` до prompt'а;
  - `status` неработающей сессии читает последний `turn/end`. Нечитаемый лог оставляет поле пустым.
- **`controller/attempt-run.ts`:**
  - `endOf` классифицирует конец;
  - `awaitTurnEnd` даёт `state-unknown` на ошибку `status` или часов;
  - `withFloor` переносит floor старта на handle адопции в `resume` и в `status`, потому что handle адопции floor не несёт;
  - checkpoint проверяет floor.
- **`execution/worker.ts`:** `ATTEMPT_END_UNKNOWN`, `unknownEnd`; оба пути, `runAttempt` и `resumeAttempt`, не закрывают неизвестный конец.
- **`controller/attempt-launch.ts`:** необязательная зависимость `escalator`, код `ATTEMPT_LAUNCH_END_UNKNOWN_CODE`. `app.ts` передаёт общий `stallEscalator`.
- **`adapter-sdk`:**
  - `FakeAgentHost` ведёт номера ходов. `settle(sessionId, kind, detail)` закрывает открытый ход с видом и событием `turn/end`, `stop` закрывает его как `aborted`;
  - `FakeAgentRuntime.start` отдаёт `turnFloor`, `status` отдаёт `lastTurnEnd` только неработающей сессии;
  - в conformance-набор агентного рантайма добавлена проверка `turn end`: floor — неотрицательное целое; у работающей сессии нет конца; после `stop` конец выше floor, вид из каталога, код короткий. Если рантайм не сообщает floor, проверка пропускается.

## Тесты

- **Новый файл `tests/attempt-turn-end.test.mjs`, 11 тестов:**
  - каталог видов;
  - floor по логу, включая испорченные номера;
  - маппинг каждой причины DSH и ограничение кода;
  - адаптер: floor читается до prompt'а, у работающей сессии конец не читается, нечитаемый лог даёт пустое поле;
  - `start` без floor не делает prompt;
  - каждый вид через порт над SDK-фейком;
  - пять случаев `state-unknown`;
  - отмена вызывающим против отказа owner'а;
  - сбой часов;
  - `resume` берёт floor старта, а не адопции, в том числе после рестарта порта;
  - legacy checkpoint без floor;
  - фейк SDK и проверка набора на рантайме, который «врёт».
- **`tests/worker-production.test.mjs`**, новый тест: прогон с неизвестным концом через production-композицию. Попытка не терминальна, `worker-report` этой попытки нет, привязки нет, граф получил переход в `needs-attention` с причиной `attempt-end-unknown` и id попытки, у launch код `ATTEMPT_END_UNKNOWN`.
- **Обновлены:**
  - `tests/attempt-run-port.test.mjs`: фейк сообщает floor и конец; ошибка `status` теперь `state-unknown`; рестарт из SQLite доносит floor до чтения `status`;
  - `tests/attempt-launch.test.mjs`: фейк `liveAttemptRuntime`;
  - `tests/runtime.test.mjs`, `tests/adapters.test.mjs`: список проверок набора;
  - `tests/board.test.mjs`: пин каталога;
  - `tests/lib/attempt-fakes.mjs`: опция `report: 'state-unknown'`;
  - `scripts/smoke.mjs`: handle фейка несёт `turnFloor: 0`, `stop` закрывает ход как `aborted`, handle адопции floor не несёт.

**Negative control**, 9 из 9 красные:
- снято сравнение с floor;
- адаптер не читает floor;
- ошибка `status` снова `failed`;
- `resume` не переносит floor;
- неизвестный вид принят как есть;
- `interrupted` прочитан как `completed`;
- воркер закрывает неизвестный конец;
- launch не эскалирует;
- фейк отдаёт конец работающей сессии. Первый вариант теста этот контроль не ловил: сразу после старта завершённого хода ещё нет. Тест усилен: start → stop → resume.

## Не закрыто

- **Отчёт `state-unknown` в UI.** Карточка показывает причину `attempt-end-unknown`. Отдельной кнопки «перечитать конец хода» нет: решение принимает человек через `task.resolve-attention`.
- **Повторное наблюдение.** Попытка, оставленная живой, сама не перечитывает конец хода. Её дальше ведут reaper §49 и detector §50 по lease и активности.
- **`waiting-human`.** Придёт с T08, см. решение 8.
