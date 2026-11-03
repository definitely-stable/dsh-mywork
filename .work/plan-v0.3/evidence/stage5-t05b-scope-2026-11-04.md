# Stage 5 — T05-B: разбор среза «причина окончания» (2026-11-04)

Разбор перед реализацией. Кода в этом коммите нет.

## Как сейчас

- **Решение о конце хода.** `attempt-run.ts` опрашивает `runtime.status(handle)` и объявляет `completed` при первом `running === false` (`attempt-run.ts:372-380`). Почему ход закончился, порт не знает.
- **Что отдаёт адаптер.** DSH-адаптер (`dsh-session.ts:677-706`) отвечает только `running`: роль играют roster, `inbox.hasPending` и `agent.status`.
- **Ошибка `status`.** Она проходит через `faultOf` и становится `failed` или `cancelled`, то есть терминальным исходом попытки.
- **Где лежит причина.** В DSH rc.5 она записана в логе сессии: `turn/end { turn, reason }`, `TurnEndReasonMap` (`packages/core/session/src/types.ts:202-233`). Варианты: `completed`, `aborted` (с cause), `blocked`, `error` (`LlmFailure`), `max-tokens`, `interrupted`, `forked`. Карта расширяема плагинами, поэтому незнакомый вид — это реальный случай, а не теоретический.
- **Доступ к причине.** `follow` маппит события в `{ seq, type, time }` и `data` теряет (`pageOf`, `dsh-session.ts:1035`). `inspect(sessionId)` (`dsh-session.ts:196-199`) отдаёт события с `data`, то есть причина адаптеру доступна.

## Подсрезы

1. **B1, наблюдение.** Аддитивное поле `AgentRuntimeStatus.lastTurnEnd?: { turn, kind, detail? }`.
   - Виды: `completed | max-tokens | aborted | error | blocked | interrupted | forked | unknown`. Незнакомый вид — это `unknown` с исходным именем в `detail`, а не `completed`.
   - Адаптер заполняет поле, только когда сессия не работает, из последнего `turn/end`, прочитанного через `inspect`.
   - Фейки и conformance-тесты `agent-runtime` обновляются вместе с полем.
2. **B2, привязка к прогону.** Наблюдение должно относиться к ходу этого прогона, а не к старому успешному ходу той же сессии (возобновление, повторный prompt).
   - Вариант: при `start`/`prompt` запомнить номер последнего завершённого хода (turn floor) и принимать только `turn/end` с бо́льшим номером.
   - Floor нужно хранить в checkpoint прогона (immutable evidence, `attempt-run.ts`), иначе после рестарта привязка теряется.
   - Форма checkpoint проверяется `isDeepStrictEqual`, поэтому это изменение формы с миграцией старых checkpoint'ов. **Решение нужно до кода.**
3. **B3, дискриминант отчёта.** `AttemptRunOutcome` получает `terminal | waiting-human | state-unknown`.
   - Только `terminal` несёт прежний `completed/failed/cancelled` и проходит `finishRun`/`afterSettle`.
   - `state-unknown` — нет `turn/end` после floor, вид `unknown`/`interrupted`/`forked`, нечитаемый лог — даёт needs-attention/recovery без терминального settlement, release и review.
   - `max-tokens`/`error`/`blocked` после подтверждённого конца — `failed` по политике.
   - Меняются вместе: контракт, `attempt-run.ts`, `worker.ts` (`finishRun`), карты исходов, события, `tests/lib/attempt-fakes.mjs`, `stage4-gate`. Сырое тело сессии в проекцию контроллера не выходит: в отчёт попадает только вид и короткий `detail`.

## Открытые вопросы

- **B2.** Где хранить turn floor и как читать checkpoint'ы, записанные до него: как `state-unknown` или как «floor = 0»? Второй вариант снова примет старый успешный ход.
- **B3.** Какой переход задачи соответствует `state-unknown`: `needs-attention` с причиной из закрытого каталога, и какой именно `NeedsAttentionReason`. Каталог закрыт, новая причина — это изменение контракта.
- **`waiting-human`.** Пересекается с T07/T08: приостановка попытки на решении человека. Нужен ли этот вид в B3 или он придёт с T08.
