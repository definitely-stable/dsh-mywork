# Шаг 5 · W-LATE · E-49 — счётчик позднего отказа (наблюдаемость без записи в журнал)

- **Карточка:** `task-4` (доска DSH, слот **W-LATE**), кампания Runtime Composition, шаг 5.
- **Режим:** execute (автор). Вердикт отчёта — `READY_FOR_REVIEW`.
- **База:** `main` HEAD `5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4` (`5e67f53`), рабочее дерево грязное — незакоммиченные слайсы шагов 1–4 (чужая работа). Коммитов, push, stash не делалось; `git` — только на чтение.
- **Мои пути записи (и только они):** `packages/execution/src/service.ts`, `tests/late-refusal-observability.test.mjs`, `.work/plan-v0.3/evidence/step5-late-report.md`. Scratch — `.tmp/step5/late/**`.

## 0. Проверка зависимости

| Условие | Доказательство |
|---|---|
| Замороженный канон прочитан по якорям | `.work/plan-v0.3/evidence/runtime-composition-recovery.md` §4.3 (`:73-77`), §10.4 (`:275-281`), §11 критерий 13 (`:343`), §12 строка «Строгость счётчика» (`:360`), §14 п.4 (`:389`); шаг `E-49` — `.work/plan-v0.3/21-STEPS-execution.md:1021-1034` |
| Канон не разъехался с моей работой | файл обновлён Lead'ом в 01:21 (376 → 392 строки); поверхность `refusals(): { readonly staleFence: number; readonly since: number }` (`:280`) и §4.3 не изменились; §1 п.4 подтверждает: «Счётчик обязан жить в памяти, и это записывается явно» |
| Ссылка `E-49` на `service.ts:413` — мёртвая, реальная точка отказа | в базовом файле это ветка `expectedFence !== taskFence` в `assertOwnership` (`:522-529` — якорь канона `:522-528`); после моих аддитивных вставок — `packages/execution/src/service.ts:545-556` |
| Зависимость шага 4 принята | §2 канона: `runtime-composition-admission-slice.md` §5, §10 — `PASS WITH FINDINGS` → `FIXES VERIFIED`; базовая линия 1236/1236 |
| Обязательство `E-49` — про **поток управления**, а не грант БД | §1 п.4: триггеры `evidence/src/schema.ts` запрещают UPDATE/DELETE/REPLACE, но не INSERT — поэтому «неавторизованный не пишет» доказывается отсутствием вызова `record(...)` до отказа |

## 1. Что сделано

Аддитивно (33 вставки, **0 удалений**, `git diff --stat` = `1 file changed, 33 insertions(+)`):

| Точка | Что | Где (после правки) |
|---|---|---|
| Интерфейс | read-only поверхность в замороженной форме | `packages/execution/src/service.ts:197-207` — `refusals(): { readonly staleFence: number; readonly since: number }` |
| Замыкание `createClaimSaga` | `let staleFenceRefusals = 0` (счётчик в памяти) и `const refusalsSince: EpochMs = now()` — время создания саги **по её часам** | `:379-390` |
| Единственная точка отказа | `staleFenceRefusals += 1` в ветке `expectedFence !== taskFence` внутри `assertOwnership`, **до** `fail(...)` | `:541-565` (ветка `:545-556`, инкремент — `:551`) |
| Реализация поверхности | `refusals()` возвращает `Object.freeze({ staleFence, since })` | `:1488-1490` |

Свойство «отказ ничего не записывает» обеспечено потоком управления: `settle` возвращает `fail(checked.error, meta)` сразу после `assertOwnership` (`:1037-1038`), а `record(...)` вызывается позже, внутри `store.transaction` (`:1085-1103`). Ни rate-limit, ни окна сброса не введено — это названный остаток (§14 п.4), а не забытый случай.

Инкремент ровно один: `Select-String` по исходнику даёт `:388` (объявление), `:390` (`since`), `:551` (единственный инкремент), `:1488-1490` (чтение).

## 2. Файлы

| Файл | Состояние | Предмет |
|---|---|---|
| `packages/execution/src/service.ts` | `M`, аддитивно | счётчик + `ClaimSaga.refusals()` |
| `tests/late-refusal-observability.test.mjs` | новый, 375 строк | три теста `E-49` |
| `.work/plan-v0.3/evidence/step5-late-report.md` | новый | этот отчёт |
| `.tmp/step5/late/probe-audit.mjs` | scratch (gitignored) | независимый сырой замер чисел audit |

Тесты читают **собранный** `packages/execution/lib/index.js`; после правки исходников пакет пересобран (см. §3), в артефакте счётчик присутствует (`lib/index.js:4389`, `:4508`, `:5197`).

### Что доказывает каждый тест

- **(а)** `a late result is refused with STALE_FENCE and grows the counter` — сага, затем второй воркер забирает задачу (первая попытка суперседится, забор `fence 1 → 2`); поздний `settle` с прежним fence даёт `STALE_FENCE` с `details = {expected: 1, actual: 2}`. Счётчик читается **до** (`{staleFence: 0, since: 1000}` — не «был неизвестен») и **после** (`1`), `since` не двигается; состояние задачи и живого attempt не изменилось.
- **(б)** `late refusals leave audit_events untouched while an authorized settle adds one row` — серия 50 отказов; `SELECT count(*) FROM audit_events` до и после совпадает и **равно 6** (два авторизованных claim'а × три audit-строки — число тоже заassert'ено). Сверяется не только audit, но и весь след записи (`artifacts`, `outbox` — по 6) и строка суперседированной попытки (`stale`, `revision 2`, `settled_at 4000`) — «ничего не записывает» проверено шире, чем audit. **Позитивный контроль:** тот же `SELECT` после авторизованного `settle` даёт **7** (`before + 1`), счётчик отказов остаётся 50.
- **(в)** `1000 late refusals give a counter of exactly 1000 and not one audit row` — 1000 отказов подряд; каждый засчитывается только если это `STALE_FENCE` **именно из ветки сравнения с fence задачи** (`details.expected === 1 && details.actual === 2`), поэтому «счётчик равен числу отказов» не может выполниться на отказах из другой ветки. Итог: счётчик **ровно 1000** (не «> 0»), audit **6 → 6**, дельта **0**.

## 3. Команды → exit → наблюдение

| Команда | exit | Наблюдение |
|---|---|---|
| `cd packages\execution; node ..\..\scripts\with-build-lock.mjs execution node ../../node_modules/tsdown/dist/run.mjs` | `0` | `Build complete in 51456ms`, 4 файла, `lib/index.js` 1:20:47; в артефакте `staleFenceRefusals` (`:4389`, `:4508`, `:5197`) |
| `node --test --test-isolation=none tests/late-refusal-observability.test.mjs` | `0` | `tests 3 / pass 3 / fail 0` (0.33 s) |
| `node --test --test-isolation=none tests/claim-saga.test.mjs` | `0` | `tests 32 / pass 32 / fail 0` — пин `:367-408` («a late result from a superseded attempt is rejected with STALE_FENCE») зелёный |
| `node --test --test-isolation=none tests/attempt.test.mjs` | `0` | `tests 12 / pass 12 / fail 0` — пин `:94-106` (`core.assertFence` / `transitionAttempt`) зелёный |
| `node --test --test-isolation=none tests/worker-restart.test.mjs` | `0` | `tests 5 / pass 5 / fail 0` — пин `:499-527` («a result that arrives after a newer attempt is rejected with STALE_FENCE») зелёный |
| `node --test --test-isolation=none tests/attempt-revisions.test.mjs` | `0` | `tests 4 / pass 4 / fail 0` — точечная проверка соседнего потребителя саги |
| `cd packages\execution; corepack pnpm run typecheck` (`tsc --noEmit -p tsconfig.json`) | `0` | без вывода, ошибок нет |
| `node .tmp/step5/late/probe-audit.mjs` | `0` | сырые числа, см. §4 |

Гонка сборки (названа, а не спрятана): между моей первой сборкой (1:18:16) и первым прогоном теста sibling-исполнитель пересобрал `packages/execution` с `clean: true` и на время опустошил `lib/` — первый прогон упал на `missing build output`. Лечение штатное: пересборка через `scripts/with-build-lock.mjs` (ожидание лока) и повторный прогон; тест-файл при этом не менялся.

## 4. Evidence

Сырой вывод независимого пробника (`.tmp/step5/late/probe-audit.mjs` — отдельный код, не тест-файл):

```
claims ok=true/true fences=1/2 refusals={"staleFence":0,"since":1000}
series=1000 codes=STALE_FENCE counter=1000 audit_before=6 audit_after=6 delta=0
positive_control ok=true audit_after_settle=7 counter_after=1000
```

**Два точных числа `SELECT count(*) FROM audit_events`:** **6** до серии из 1000 отказов и **6** после (дельта **0**); позитивный контроль — авторизованный `settle` → **7**. Счётчик отказов = **1000** (ровно), `refusals()` до серии = `{staleFence: 0, since: 1000}`.

Критерий 13 §11: `SELECT count(*) FROM audit_events` до/после 1000 отказов не меняется (6/6) ✓; позитивный контроль добавляет строку (7) ✓; счётчик равен числу отказов (1000) ✓. Проверено и по тесту (`assert.equal` на точные значения), и по пробнику.

## 5. Ограничения (названные, не умолчанные)

1. **Rate-limit и окно сброса не введены** — прямое требование карточки и §4.3; счётчик копится целым числом за время жизни саги. Остаток §14 п.4.
2. **Счётчик внутренний.** Наружного канала нет: `productTelemetry` (решение `D16`) в живом профиле не смонтирован. Поверхность наблюдаема только через `ClaimSaga.refusals()`; экспорт в наблюдаемость приложения — слот W-LIFE (`app.ts`), не мой.
3. **Счётчик пер-сага**, а не глобальный: две саги над одним store имеют каждая свой счётчик. Это следствие замороженной формы (замыкание `createClaimSaga`).
4. **Считается ровно ветка «fence задачи»** внутри `assertOwnership` (случай §17 «поздний результат суперседированной попытки»), как и заморожено в §4.3. Второй источник `STALE_FENCE` в той же функции (`assertFence` против собственного токена попытки) не считается; в сценариях E-49 он недостижим (задача выдаёт fence монотонно, живая попытка всегда держит последний).
5. **Мутационные проверки — не мои.** Карточка запрещает мутации в этом слоте; строка §12 «писать audit-строку на отказ → красный критерий 13» остаётся за Lead'ом. Невакуумность тестов обеспечена точными значениями (0 → 1; 0 → 1000; 6 → 6 → 7), а не «> 0».
6. **Полный набор, `smoke`, `run-counter`, `check-plan-citations` не запускались** — это гейты Lead'а; здесь только точечные наборы писателя.
7. Ссылки в шаге `E-49` на `service.ts:413` и на «периодический сброс в метрику» (шаг 2 канона `21-STEPS-execution.md:1030`) устарели/отменены замороженным §4.3 — исполнено по §4.3, не по букве `E-49`.

## 6. Статус

**READY_FOR_REVIEW.** Работа не принята (приёмка — за владельцем), коммитов нет, чужие файлы не тронуты, живой профиль и доска не затронуты, модельных вызовов и субагентов не было.
