# T05-C: cache accounting, call lifecycle and scheduler budgets

**Результат:** заданный кодовый срез реализован в рабочем дереве на базе `e711e03`. Полный gate — **exit 0**, независимое итоговое read-only review — **approved, без оставшихся существенных замечаний**. Коммит, переключение рабочего DSH и live-canary не выполнялись. Это не закрытие всего T05 или Stage5.

[Спецификация](SPEC.md) · [План 27](../../27-T05-C-ACCOUNTING-LIFECYCLE-2026-11-07.md) · [Независимое review](REVIEW.md)

## Что изменено

- `ModelRate` получил optional cache read/write rates; usage нормализуется в четыре buckets и независимый total. Проверяются safe integers, противоречия и overflow. `100 + 50 + 20 + 10 = 180 tokens`; ставки `2 / 0.2 / 4 / 3` дают **320** в прежней единице стоимости. Reasoning повторно не добавляется. Aggregate-only usage может иметь известные tokens и неизвестную цену; пропущенный bucket не считается нулём без доказательства.
- `model_request` остаётся authority: report тарифицируется собственной дельтой, replay не добавляет расход, новый rate/route не переоценивает предыдущие reports. Task/workspace budgets — проекции, второго накопительного balance нет.
- В allocator добавлены только хвостовые `model-request-accounting` и `model-request-call`. Frozen старые DDL/версии и declaration revisions не менялись. Legacy evidence сохраняется; недоказанный charge остаётся unknown после restart, историческая цена по новым rates не восстанавливается.
- Структурный `llm/stream` сверяет durable reservation, actual route, controller/attempt ownership после ожидания; `agent/pre-step` резервирует, `session/event` отражает usage. Call journal хранит отдельные queue wait и downstream wall time, ordinal/outcome/state. Iterator finally закрывает вызов; один abort не освобождает выполняющийся stream.
- Optional `providerConcurrency` ограничивает exact provider ID общим SQLite FIFO для MyWork workspace/reviewer/subagent calls данного controller/deployment. Absent provider cap означает отсутствие ограничения и явно отражён в diagnostics. Unknown calls занимают capacity до положительного proof; TTL/epoch не являются proof.
- Activation/safety/stream recovery ожидают owner `sessionController.inspect`. Принимается exact own-session/turn end; fork-inherited и synthetic interrupted/forked endings не освобождают слот. До await захватываются call ordinals; будущий retry не наследует старое подтверждение. Recovery не выдумывает end timestamp и не возвращает возможный расход.
- Scheduler пакетно читает task/current-UTC-day budget в одном controller snapshot. Claims имеют известный нулевой token/cost charge; positive model requests по-прежнему проходят estimate/reservation guard. Attempts и действительно начатые review claims читаются из durable tables, reject successor повторно не списывается, planner=0, steps нового run=0. Нечитаемый store не заменяется пустым бюджетом.

## Проверки

| Проверка | Наблюдавшийся результат |
| --- | --- |
| Полный [check.log](check.log) после свежей сборки | **exit 0**: runtime/typecheck/build/smoke PASS; **2515/2515**, failed/cancelled/skipped 0; full plan citations и repository-only ledgers PASS |
| [Профильный набор](focused.log) после исправлений review | **99/99**, exit 0, failed/cancelled/skipped 0 |
| [Дополнительная композиция](review-delta.log) | **6/6**: cold-store, auxiliary refusal, production proof, два шага reviewer subagent, exact owner metadata и source wiring |
| [Negative controls](negative-controls.log) | Исключить cache bucket / обойти slot acquisition / отключить task projection — три ожидаемых assertion failure, каждый exit 1 |
| [Source fingerprint](source-fingerprint.json) | **557 до / 557 после**, `changed: []`; [manifest](source-files.json) |
| Независимое review после полного gate | Approved; оставшихся существенных findings нет; reviewer не редактировал код и не выполнял сборки/full suite |

Полный test run занял 782375 ms. Проверки включают real SQLite и real bd, fake-provider worker → parallel subagents → review → restart; запрещённые вызовы не доходят до provider. Call tests различают queue 30 ms / stream 70 ms, cap=2, несколько workspace/provider, отмену, retries, reload/recovery, обратный ход часов, unknown outcome, failed completion persistence и cold unavailable store.

Negative controls воспроизводятся [script](negative-controls.mjs) на отдельных копиях bundles; исходные bundles до/после совпадают. Подробности: [cache](negative-cache.log), [slot](negative-slot.log), [projection](negative-projection.log).

## Окружение и команда

Node **24.22.1**, pnpm **12.4.2**, SQLite **3.53.4**; системный Node 26 не использовался. `corepack` отсутствует, Windows PATH shim pnpm не запускается вложенным runner. Выполнен тот же полный check script через штатный JS entry pnpm:

```powershell
$env:PATH='C:/Users/Dmitry/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;'+$env:PATH
$env:npm_execpath='C:/Users/Dmitry/AppData/Roaming/npm/node_modules/pnpm/bin/pnpm.mjs'
node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs check
```

Launcher получил разрешённый доступ к собственному кэшу pnpm; зависимости не добавлялись. Runtime/source файлы во время итогового gate не менялись. После него обновлены только evidence/статусы планов и повторены документальные проверки.

## Исправления при проверке

TDD подтвердил старые cache/overflow разрывы и новые boundary cases. Один ранний check остановился на старом smoke migration-count pin (29 вместо 31), пин обновлён. Два промежуточных прогона остановлены исполнителем после подтверждённых red regressions/review findings и не выдаются за успешную приёмку.

Исправлены: удвоение резерва completed-without-usage вызова; abort после acquire до next; частичное освобождение failed-call → cancelled-retry; второй шаг subagent рецензента; cold-store bypass; auxiliary reservation reuse; abort при потере store; production completion proof; local active marker после failed close. Независимые воспроизведения и disposition записаны в [REVIEW.md](REVIEW.md).

## Границы и риски

- **Legacy unknown** может блокировать строгие task/workspace ceilings до отдельного подтверждённого reconciliation. Это сохранение неопределённости, не восстановление цены по сегодняшним rates.
- **Guarded compaction/session-title отклоняются до dispatch:** у этих auxiliary calls нет собственной reservation/settlement. Они не могут использовать резерв агентского шага. До первой hydration недоступная книга не доказывает foreign-сессию.
- Unknown call outcome консервативно удерживает provider capacity; отсутствие owner API или настоящего completion proof не освобождает её. Wall time только учитывается, не ограничивается.
- Общий provider-account limiter, task time budget, новый timeout, planner/optimizer runtime, T17 HTTP/CLI aggregation и переключение рабочего DSH вне среза. Live-canary не выполнялся.
