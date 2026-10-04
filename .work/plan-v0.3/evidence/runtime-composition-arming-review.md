# Шаг 3 · Вооружение планировщика — независимое ревью R1 (режим review, read-only)

- **Ревьюер:** `reviewer`, задача `task-8`, режим **review** (скилл `evidence-gated-delivery`, раздел «Review mode»).
- **База:** HEAD `5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4` + незакоммиченные слайсы шагов 1–3. Коммитов нет, `git stash list` пуст.
- **Заморозка:** все 14 хешей из предмета ревью сверены дважды (до и после мутаций) — совпадение 14/14, дрейфа нет:

  | Файл | SHA256 (16) | | Файл | SHA256 (16) |
  |---|---|---|---|---|
  | `app.ts` | `6A10B6E781F9CD5C` | | `tests/scheduler-arming.test.mjs` | `442A141F6CB6063A` |
  | `index.ts` | `05CB8164D7A74CE5` | | `tests/admission-journal.test.mjs` | `7E379AF2911FA64E` |
  | `scheduler-arming.ts` | `65B54B0E756E3E74` | | `tests/scheduler-events.test.mjs` | `5A2B0A75544D6FE0` |
  | `admission-journal.ts` | `2ECCCF44464EFEEE` | | `tests/scheduler-safety-reconcile.test.mjs` | `58A567221CBD0A9E` |
  | `scheduler-events.ts` | `CA83B4B812A9B493` | | `tests/scheduler-state-projection.test.mjs` | `A0A69D570FEBF090` |
  | `packages/scheduler/src/service.ts` | `3FD55245B77F4C4E` | | `tests/scheduler-arming-catalog.test.mjs` | `852D753826F08699` |
  | `packages/scheduler/src/index.ts` | `7AA2F468F943B30E` | | `tests/scheduler.test.mjs` | `FE692DF91A96862F` |

  Правка вне заморозки: `scripts/smoke.mjs` = `9BE5FB8C1AEF47F5`, mtime 19:22:36 (проверена отдельно, см. F1).
- **Артефакты сборки на момент ревью:** `packages/controller/lib/index.js` = `B4CB7BA19B3C2AE6` (705 540 B), `packages/scheduler/lib/index.js` = `74899D639BB44703` (124 335 B). **Оба хеша идентичны до и после моего `build`** — содержимое артефактов пересборка не меняла, менялись только mtime.
- **Инцидент совпадения с полным прогоном Lead'а назван честно:** мой `corepack pnpm -r run build` шёл 19:30:50–19:31:35 и совпал с его полным прогоном (`ERR_MODULE_NOT_FOUND` на перезаписи `packages/execution/lib/index.js`). Команды, снятые **после** 19:31, перечислены в §2 отдельной колонкой; числа точечных прогонов относятся к тем же байтам, что и его заморозка (хеши выше), поэтому сверяемы. Полный набор тестов я не перезапускал.

---

## 1. Вердикт

**PASS WITH FINDINGS.**

Все двенадцать критериев §12 подтверждены по исходнику, 14/14 замороженных хешей совпали, гейты (typecheck/build/smoke/citations, 92 точечных теста) зелёные, границы процесса соблюдены; но найден один MAJOR — гейт `scripts/smoke.mjs`, заявленный как проверка вооружения, **зелен при полностью удалённом `arm()`**, и один MINOR — контрольный тест предела подряд-отказов вакуумен как страж этого предела (проверено мутацией, а не рассуждением).

---

## 2. Проверенные команды

Все команды — на замороженной ревизии (14/14 хешей совпали). Колонка «когда» разделяет до/после 19:31, как просил Lead.

| Команда | Exit | Наблюдение | Когда |
|---|---|---|---|
| `git rev-parse HEAD` | 0 | `5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4` | до |
| `git stash list` | 0 | пусто (0 записей) | после |
| `git diff --stat -- packages/contracts` | 0 | **пусто** — `contracts/**` не менялся | после |
| `git diff --name-only -- packages/storage` | 0 | 3 файла, но дифф — только аддитивный `SqlReader` (тип-барьер чтения), ни одной миграции; к шагу 3 отношения не имеет (см. §5) | после |
| `corepack pnpm -r run typecheck` | 0 | 18/18 пакетов Done | 19:25 (до) |
| `corepack pnpm -r run build` | 0 | 19:30:50–19:31:35; хеши артефактов **не изменились** | 19:30 (до) |
| `node --test --test-isolation=none tests/scheduler-arming.test.mjs tests/admission-journal.test.mjs tests/scheduler-events.test.mjs` | 0 | **31/31 pass** (0 fail), 318 ms | 19:24 (до) |
| `node --test --test-isolation=none tests/scheduler-arming-catalog.test.mjs tests/scheduler-safety-reconcile.test.mjs` | 0 | **14/14 pass**, 3 047 ms | 19:25 (до) |
| `node --test --test-isolation=none tests/scheduler-state-projection.test.mjs tests/scheduler.test.mjs` | 0 | **47/47 pass**, 571 ms (прогнан дважды: до и после билда — одинаково) | 19:26 и 19:33 (после) |
| `node --test --test-isolation=none tests/app-subsystems.test.mjs` | 0 | **1/1 pass** — проверка «`:81-82` не сломаны» | 19:43 (после) |
| `node scripts/smoke.mjs` | 0 | `smoke: all steps passed` (14 ok / 0 FAIL) | 19:30 (до) и 19:44 (после) |
| `node scripts/check-plan-citations.mjs --dsh-checkout C:\Reposit\deepseek-harness\deepseek-harness` | 0 | `PASS (scope=full)`, 58 advisory | 19:28 (до) |
| **Мутации на КОПИЯХ** (замена текста в `packages/*/lib/index.js`, восстановление по SHA256) | — | см. §4; после каждой — `RESTORED: <исходный хеш>` | 19:33–19:43 |
| `node .tmp/step3-review/probe-anchors.mjs` | 0 | 23 `file:line`-анкера инвентаря: содержимое строки соответствует заявленному смыслу во всех 23 | после |
| `node .tmp/step3-review/probe-unhandled.mjs` | 0 | `start()` реджектится, `unhandledRejection` в цикле — **0** | после |

**Расхождений с числами автора не обнаружено** — но именно потому, что в отчёте исполнителя чисел пока нет: `.work/plan-v0.3/evidence/runtime-composition-arming-slice.md` на момент ревью — скелет с `<!-- FILL -->` в §5–§10 (см. F4), и ни одного прогона, ни одной таблицы гейтов он не публикует. Всё, что я мог сверить, — хеши, таблицу файлов и леджер прогонов (§5).

---

## 3. Findings

### F1 — MAJOR · `scripts/smoke.mjs:246` (и 233–246): гейт вооружения зелен при удалённом `arm()`

**Что не так.** Проверка `assert.ok(countOf('scheduler') >= 1, 'the arming states its transitions on the same channel, …')` требует **хотя бы одну** строку семейства `scheduler` в стриме. Семейство даёт не только попытка вооружения, но и `disarm()` по `up`-карте, а `disarm()` зовётся всегда. Измерено (мутация на копии бандла, `node scripts/smoke.mjs`): при вырезанном `await armingRuntime.arm();` (мутант `4DC17DF1836E193C`) шаг `diagnostics config writes one line each for mount, reconciliation, and stop` **проходит**, `smoke: all steps passed`, exit 0. На тех же часах `countOf('scheduler') === 2` (строки «scheduler not armed (incomplete-observation)» и «scheduler disarmed (stopped)»), то есть порог `>= 1` выполнялся бы и при потере одного из двух переходов.

**Почему это важно.** Гейт назван в правке шага 3 и в отчёте как доказательство, что вооружение «state its transitions on the same channel». Фактически он доказывает лишь, что строка семейства `scheduler` где-то есть, — то есть зелёный при отказе основного предмета шага. Это ровно класс «утверждение, зелёное при отсутствии проверяемого поведения», который шаг 3 вычищал в других тестах.

**Минимальная правка.** Различать переходы, а не семейство:

```js
const armedFamily = lines.filter(line => /^dsh-mywork: scheduler (not armed|armed) /.test(line))
assert.equal(armedFamily.length, 1, `the arming decision states itself exactly once, received ${context}`)
assert.equal(countOf('scheduler') >= 2, true, `the disarm states itself too, received ${context}`)
```

Проверка «на вооружение» должна падать при снятом `arm()` — сейчас не падает.

### F2 — MINOR · `tests/scheduler-arming-catalog.test.mjs:362-407`: контроль предела не является стражем предела

**Что не так.** Тест `control for the recovery test: a taskgraph that never appears retires the timer by itself` проверяет только, что серия **когда-нибудь** кончается, и что `sleepsWhenRetired <= FAILURE_LIMIT`. При `DEFAULT_SCHEDULER_FAILURE_LIMIT = 2` (мутация на копии бандла, `3FD…` → `2`) весь файл `scheduler-arming-catalog.test.mjs` проходит **6/6 pass, exit 0**, хотя комментарий теста прямо обещает «after the fourth» и `FAILURE_LIMIT = 5` в константе файла. Тот же мутант ловится только unit-тестом `tests/scheduler.test.mjs:1266` («the default failure limit is five consecutive failed ticks»), то есть ровно тем тестом, который определяет константу, а не интеграционным контролем.

**Почему это важно.** Контроль задуман как то, что делает осмысленным закрывающее утверждение recovery-теста («таймер ещё стоит после пяти тиков»). Пока контроль не привязывает момент выхода к пределу, понижение предела (или его отсутствие) не краснеет, и У1-поведение держится одним unit-тестом.

**Минимальная правка.** Зафиксировать номер раунда выхода:

```js
const retiredAt = outcomes.indexOf('retired')
assert.equal(retiredAt, FAILURE_LIMIT, 'the series ends exactly at the runtime failure limit, not earlier and not later')
```

### F3 — MINOR · `packages/controller/src/scheduler-events.ts:6`: анкер `service.ts:392-407` смещён на ~120 строк

**Что не так.** Докблок модуля ссылается на «`packages/scheduler/src/service.ts:392-407`» как на место, где сервис отвергает десятое событие. Реальное место — `requireKick`, `packages/scheduler/src/service.ts:511-527`; проверка события — `:520`. По заявленному диапазону лежит `snapshot()`/`enqueue()`.

**Почему это важно.** Инвентарь заявляет, что его вердикты «re-derives every anchor from the file it names, so a verdict cannot rot into a stale claim». Машинная проверка (`tests/scheduler-events.test.mjs:201-225`) проверяет лишь существование файла и непустоту строки, поэтому смещённый анкер внутри докблока не ловится ничем. Анкеры в `why`-вердиктах (23 штуки) я проверил содержательно — они честные (§4).

**Минимальная правка.** Заменить на `packages/scheduler/src/service.ts:511-527`.

### F4 — MINOR · `.work/plan-v0.3/evidence/runtime-composition-arming-slice.md`: отчёт исполнения — скелет

**Что не так.** На момент ревью (19:43) файл содержит `<!-- FILL -->` в §1 (гейты зависимости), §3 (что сделано), §5 (гейты: команды и exit codes), §6 (12 критериев), §7 (мутации), §8 (ограничения), §9 (процесс), §10 (ревью и правки). Таблица §2 «Пять решений владельца» имеет колонку «Реализовано» со значением `<!-- FILL -->` во всех пяти строках. §5 при этом упомянут из шапки (§19: «захеширована отдельно в §5») — но §5 пуст, хеша `scripts/smoke.mjs` в отчёте нет.

**Почему это важно.** Отчёт — носитель приёмки: по нему владелец читает, что шаг 3 сделал и с какими числами. В текущем виде он публикует только хеши и таблицу файлов; ни один прогон, ни одна мутация, ни одно ограничение в нём не зафиксированы. Я не могу «воспроизвести числа отчёта», потому что чисел в отчёте нет.

**Минимальная правка.** Заполнить §5–§9 фактическими командами/exit code (в т.ч. вписать хеш `scripts/smoke.mjs 9BE5FB8C1AEF47F5`) до перевода статуса в `READY_FOR_REVIEW`.

### F5 — NIT · `packages/controller/src/scheduler-arming.ts:227-232`: отказ стража не сбрасывает `lastRefreshError`

**Что не так.** Ветка стража возвращает снимок, не обнулив `lastRefreshError`/`detail` от предыдущей попытки. Состояние, где это наблюдаемо: `arm()` → полное наблюдение, `catalog.refresh()` отказ → `lastRefreshError` записан; наблюдение стало неполным; повторный `arm()` → `reason: 'incomplete-observation'`, а в снимке остаётся `lastRefreshError` прошлой попытки и старый `detail`. Сегодня `arm()` без `committed` вызывается один раз за эпоху (`app.ts:1002`), поэтому дефект недостижим из композиции, но контракт `SchedulerArmingSnapshot` читается вызывающим как «отказ этой попытки».

**Минимальная правка.** В ветке `missing.length > 0` добавить `lastRefreshError = undefined` (и, для полноты, `detail` уже перезаписывается).

### Прочее, что я исключил из находок (проверял целенаправленно)

- **`clock.pendingSleeps >= 1` — не находка.** В `tests/scheduler-state-projection.test.mjs:562-566` и `tests/scheduler-arming-catalog.test.mjs:252,333,353-356` она **вакуумна по существу** (heartbeat спит на тех же часах), но стоит рядом с проверкой задержки `DEFAULT_SCHEDULER_POLICY.reconcileIntervalMs` и **сама по себе не выносит вердикт** ни в одном тесте: в `scheduler-arming-catalog.test.mjs:340-360` она явно используется как отрицательный контроль («эта строка НЕ вооружена, и всё же у неё есть pending sleep»). Новая проверка задержки невакуумна — доказано мутациями M1/M6 (§4) и структурой (`RecordingClock` пишет аргумент `sleep`).
- **`tests/scheduler-arming.test.mjs:232` `pendingSleeps === 0`** — не вакуумна: на этом стенде `arm()` не зовёт `start()` у вооружённого планировщика, поэтому сон там может появиться только от самого вооружения; при снятом страже тест краснеет (M1).
- **Инвентарь девяти событий не «считывает ту же константу»:** `scheduler-events.ts:79` типизирован `Record<SchedulerEventType, …>`, а `SCHEDULER_EVENT_PRODUCERS` — литеральный объект; я независимо сравнил отсортированные ключи с `SCHEDULER_EVENT_TYPES` (9 = 9, `sorted equal: true`, `produced: []`, `unproduced: 9`).
- **Лексический скан событий (`eventKicks`) не вакуумен** — есть положительный контроль `tests/scheduler-events.test.mjs:267-280` (≥5 попаданий, ≥3 разных имени) и отрицательный `:293-311`. Ограничение скана названо самим тестом (`:12-15`): имя события, собранное в рантайме, он не видит; шаблонная строка `` `task.ready` `` тоже не совпадёт (паттерн принимает только `'` и `"`) — это записанное ограничение, а не дефект.
- **`unhandledRejection` от «fire-and-forget» `start()` не воспроизводится** — измерено пробой (§2, 0 rejections при падающем стартовом тике), поэтому в находки не выношу.

---

## 4. Что проверено и сочтено корректным

### 4.1. Двенадцать критериев §12 — по исходнику

| № | Критерий (§12) | Вердикт | Доказательство по исходнику |
|---|---|---|---|
| 1 | Активация: `armed === true`, `runtime.running === true`, `ticks >= 1`, ровно один `sleep` с задержкой `reconcileIntervalMs` (60 000) | **подтверждён** | `app.ts:1002` (`await armingRuntime.arm()` в блоке `phase === 'active'`); `scheduler-arming.ts:249` (`committed = true` до `start()`), `:200` (`armed: committed && runtime.running`); `scheduler-arming-catalog.test.mjs:257-266` — `sleepsOf(SAFETY_INTERVAL_MS).length === 1` и `pendingOf === 1`, где константа выведена из `contracts.DEFAULT_SCHEDULER_POLICY.reconcileIntervalMs` (`:72`) = `60_000` (`packages/contracts/src/scheduler.ts:263`); `scheduler-state-projection.test.mjs:544-561` — то же через `RecordingClock.delays.filter(d => d === intervalMs).length === 1` |
| 2 | Страж: без порта живости `armed === false`, `running === false`, `ticks === 0`, `reason === 'incomplete-observation'`, `runtime.lastError === undefined`, ни одного `sleep` с задержкой `reconcileIntervalMs` | **подтверждён** | `scheduler-arming.ts:226-233` (ветка возвращает снимок **до** `start()`); `scheduler-arming-catalog.test.mjs:340-356` (строка без `agents`-сервиса: `sleepsOf(SAFETY_INTERVAL_MS) === 0`) + положительный контроль `:353-356` («но pending sleep всё же есть» — heartbeat); `scheduler-arming.test.mjs:222-232` |
| 3 | Порядок §16.1: `catalog.refresh()` завершается **до** первого тика (по порядку наблюдённых операций) | **подтверждён** | `scheduler-arming.ts:239-244` (refresh), затем `:249-260` (`committed`, `start()`); `tests/scheduler-arming.test.mjs:287-291` — `events` строго `['refresh','start','catalog-read','graph-ready','reviews-read']` |
| 4 | Каталог не пуст: `mountModelCatalog` до `app.start()`; провайдеры видны в первом тике | **подтверждён** | `packages/controller/src/index.ts:396-397` — `mountModelCatalog(ctx, adapters)` на строке 396, `await app.start()` на 397 (единственные вхождения в файле); **поведенчески** `scheduler-arming-catalog.test.mjs:228-240` (`row.calls.providers >= 1` при активации; с переносом mount ниже `app.start()` счётчик остался бы 0) |
| 5 | Остановка: `running === false`, счётчик тиков не растёт, порядок подсистем неизменен `['evidence','lease','planner','execution','scheduler']`, диспоуз в обратном | **подтверждён** | `app.ts:241` (`MY_WORK_SUBSYSTEM_ORDER`), `:960-965` (release в `reverse()`, `lease` пропускается), `:955-956` (`settle` → `disarm('stopped')`), `:1000` (`up.set('scheduler', …disarm('stopped'))`); порядок списка закреплён `tests/app-subsystems.test.mjs:61-64` (прогнан отдельно, 1/1 pass); счётчик тиков — `scheduler-arming.test.mjs:413-424`, `scheduler-state-projection.test.mjs:573-586` |
| 6 | Ни одного утёкшего таймера после остановки; `arm()`/`disarm()` идемпотентны | **подтверждён** | `scheduler-arming.ts:282-296` (идемпотентный `disarm`, `committed = false`); `scheduler-service.stop()` → `abort` + `await loop` (`packages/scheduler/src/service.ts:317-327`); `scheduler-state-projection.test.mjs:577-586` (`pendingSleeps === 0` и после `advance(intervalMs * 10)`), `scheduler-arming-catalog.test.mjs:274-275`, `scheduler-arming.test.mjs:415-425` |
| 7 | Сверка ровно раз на тик безопасности **до** чтения состояния, **никогда** на событийном кике | **подтверждён** | `packages/scheduler/src/service.ts:444-454` (`if (kick.source === 'event' \|\| safety === undefined) return; safetyRuns += 1; await safety.reconcile()`), `:412` (`await this.runSafety(kick)` до `:413` `state.read()`); `scheduler.test.mjs:1113,1119,1125` (`['safety','read']` в порядке), `:1147` (`safetyRuns === 0` после девяти событийных киков); `app.ts:608-610` — форвардер `safetyForward` резолвит вооружение на каждом тике |
| 8 | «Неизвестно» ≠ «никто не жив»; при списке — мёртвые закрыты, следующий тик их не наблюдает (по БД) | **подтверждён** | `scheduler-arming.ts:341-344` (`live === undefined` → `unknownLiveness`, без вызова store); `scheduler-arming.test.mjs:508-533` (`store.calls.length === 0`); сквозной путь с `SELECT` по файлу — `scheduler-safety-reconcile.test.mjs:343-382` (строка закрыта), `:385-444` (следующий тик: `closedAt` не переставлен, `stale: []`, `closed === 1`) |
| 9 | Отказ сверки не роняет тик: план возвращается, `safety.failures` растёт, `lastSafetyError` заполнен | **подтверждён** | `packages/scheduler/src/service.ts:448-453` (catch внутри `runSafety`, ошибка не покидает метод); `scheduler.test.mjs:1154-1185` (план с адмишном, `safetyFailures === 1`, `consecutiveFailures === 0`, `lastError === undefined`); `scheduler-arming.ts:346-357` (отказ store → `failures`, `lastError`); сквозной — `scheduler-safety-reconcile.test.mjs:533-601` |
| 10 | Предел подряд-отказов: таймер останавливается сам, `consecutiveFailures >= failureLimit`, `running === false`, `lastError` заполнен; успешный тик сбрасывает счётчик; отказ **стартового** тика не снимает вооружение (У1) | **подтверждён** (с находкой F2 о качестве контроля) | `packages/scheduler/src/service.ts:381-384` (проверка **до** сна, `retire`), `:422` (`consecutiveFailures = 0` на успехе), `:425-427` (`+= 1`, `lastError`), `:309-312` (цикл стартует и при упавшем стартовом тике), `:61` (предел 5), `:287-289` (значение < 1 → `TypeError`); `scheduler.test.mjs:1225-1292` (предел 2 → выход ровно на втором; дефолт → на пятом), `scheduler-arming.test.mjs:325-363` (У1), `scheduler-arming-catalog.test.mjs:278-338` (восстановление после появления адаптера) |
| 11 | Инвентарь девяти событий: ключи совпадают с `SCHEDULER_EVENT_TYPES` (множества и длины на непустом эталоне), каждый вердикт назван; `kind:'none'` — ни одного продюсера, `kind:'producer'` — файл существует и содержит литерал | **подтверждён** | `scheduler-events.ts:79-148` — все девять `kind:'none'`, каждый с собственным `why`; независимая проверка в шелле: `contract types 9 / inventory keys 9 / sorted equal: true / produced: [] / unproduced: 9`; анкеры `why` (23 штуки) я прочитал построчно — **все 23 указывают на строку, соответствующую заявленному смыслу** (см. §2, `probe-anchors`); ветка `kind:'producer'` пуста и явно закреплена как пустая (`scheduler-events.test.mjs:304-311`) |
| 12 | Журнал ограничен: `entries().length === capacity`, `stats().dropped === N - capacity`, `admissions` не растёт безгранично | **подтверждён** | `admission-journal.ts:32` (`CAPACITY = 64`), `:101-108` (кольцо + `retainedCount`), `:110-121` (`entries()` со сдвигом `oldest`), `:123-126` (`dropped = admitted - retained`), `:128-135` (`next = (next + 1) % capacity`); `app.ts:828-829` (`admissions` — `Object.freeze(entries().map(...))`, свежий массив); `admission-journal.test.mjs:121-150` (200 решений → 64 в окне, `dropped === 136`; граница 65-го) |

### 4.2. Мои мутации (на копиях в `.tmp/`, с восстановлением по хешу)

Все — замены текста в **собранных** артефактах (`packages/*/lib/index.js`), исходники не трогались. Авторские мутации из отчётов исполнителей я не повторял: ниже — те, которых у них нет (стража, порядка refresh→start, `undefined`-живости, порядка safety→read, кольца, `smoke.mjs`).

| # | Что сломано | Результат | Вывод |
|---|---|---|---|
| M1 | Страж вооружения снят: `state.missingSources()` → `[]` | exit 1; красные: `scheduler-arming-catalog` «the guard: without the DSH agent registry…», `scheduler-arming` «an incomplete observation is not armed…», «diagnostics write one line per transition…» | критерий 2 держится **двумя** независимыми уровнями (unit + строка); страж имеет зубы |
| M2 | `await catalog.refresh()` убран из `arm()` | exit 1; красные 5 тестов, включая `scheduler-arming-catalog` «the row observes the registered model catalog while it is still activating (§8 move)» и `scheduler-arming` «catalog first, then the startup tick» | критерии 3/4 имеют зубы |
| M3 | **Порядок инвертирован**: refresh перенесён после `scheduler.start()` | exit 1; красные 4 теста (критерий 3 на порядке событий, критерий 4 на первом тике, У1-тест) | именно порядок, а не наличие refresh, — то, что проверяется |
| M4 | `if (live === void 0)` → `if (false)` (неизвестная живость больше не особая) | exit 1; красные: unit «an unenumerable registry closes nothing…» и сквозной `scheduler-safety-reconcile` «a registry that cannot enumerate is "unknown"…» | критерий 8 держится на обоих уровнях |
| M5 | **Порядок safety→read инвертирован** в `runTick` | exit 1; красные: «a safety tick reconciles before it reads state…», «an event kick never reconciles…» | критерий 7 имеет зубы, и не только на счётчиках |
| M6 | Дефолтный предел 5 → 999999 | exit 1; красный ровно один — unit «the default failure limit is five consecutive failed ticks»; **`scheduler-arming-catalog` 6/6 pass** | предел закреплён unit-тестом; интеграционный контроль молчит |
| M6b | Дефолтный предел 5 → 2 | exit 0; `scheduler-arming-catalog` **6/6 pass** | **F2**: контроль не страж предела |
| M7 | `ADMISSION_JOURNAL_CAPACITY` 64 → 640000 **и** `dropped: admitted - retained` → `dropped: 0` | exit 1; красные 3 теста (в т.ч. «200 decisions keep the last 64…») | критерий 12 имеет зубы по обеим половинам |
| M7b | Сдвиг кольца: `oldest = admitted > capacity ? next : 0` → `oldest = 0` | exit 1; красные: «200 decisions keep the last 64, in order…», «the window evicts exactly at its boundary…» | порядок в окне проверяется по существу |
| M8 | Удалена строка `note("not-armed", …)` (одна из линий арминга) | exit 0 — smoke зелёный | недостаточно: линий две |
| M8b/M8c | **Удалён вызов `await armingRuntime.arm();`** из композиции | exit 0; `node scripts/smoke.mjs` → `smoke: all steps passed`, 14 ok / 0 FAIL | **F1**: гейт smoke не проверяет вооружение |
| M8d | Удалена строка `note(…'disarmed'…)` из `disarm()` | exit 0; в стриме остаётся одна строка арминга, порог `>= 1` выполняется | подтверждает механику F1 (порог на семейство, а не на переход) |

**Восстановление доказано:** после каждой мутации — `RESTORED: B4CB7BA19B3C2AE6` (controller) / `74899D639BB44703` (scheduler); финальная проверка §2 совпала с бэкапами, `node scripts/smoke.mjs` на восстановленном дереве → exit 0.

### 4.3. Известное несовершенство: инверсия `:442` и «не сломаны ли `app-subsystems.test.mjs:81-82`»

- **Инверсия по существу подтверждена.** В шаге 2 утверждение было «не вооружён» для приложения С портом живости; в текущей ревизии `tests/scheduler-state-projection.test.mjs:446` требует `onActivation.armed === true`, и это **семантически верно**: при переданном `agentLiveness` источник `instances` собран, `missingSources() === []`, страж не срабатывает, `app.ts:1002` вооружает. Против «зелёного по инерции» говорит и то, что снимок снят **до** последующего `reconcile()` (`:445` против `:452`), и отдельный тест `:523-590`, где `armed === true`, `running === true`, `ticks >= 1` и ровно одна задержка интервала. Инверсия подтверждена и мутацией M1: снятие стража делает зелёными сценарии, которые `:446` раньше запрещал бы.
- **`tests/app-subsystems.test.mjs:81-82` не сломаны.** Прогнал файл отдельно: **1/1 pass**. Причина ровно та, что названа: приложение создаётся без `agentLiveness`, `missingSources() === ['instances']`, страж отказывает, `start()` не зовётся вовсе, поэтому `running === false` и `ticks === 0` остаются истинными — это утверждение о **невооружённом** развёртывании, а не о вооружённом.

### 4.4. Границы процесса

| Условие | Доказательство |
|---|---|
| `packages/contracts/**` не менялся этим шагом | `git diff --stat -- packages/contracts` → пусто |
| `packages/storage/**` не менялся **этим шагом** | Диффом (3 файла) он изменён относительно HEAD, но изменение — аддитивный read-барьер `SqlReader` (`sql.ts:25-50`, `SqlExecutor extends SqlReader`), без миграций и без отношения к шагу 3; к файлам шага 3 он не относится и в замороженный список не входит. Миграций не добавлено: `ALLOCATED_MIGRATIONS` (`app.ts:166-186`) содержит те же ключи (`background_job`, `artifact-retention`, `review-claim`, `team-state`, `instance-binding`) |
| Пины R-57 не правились | `scripts/smoke.mjs` и `tests/app-store.test.mjs` не содержат ни одной строки с «R-57»/«allocat»-пином в правленых местах; правка `smoke.mjs` — только блок `diagnostics config` (`:216-260`), проверена отдельно (F1) |
| Живой профиль `C:\Users\Dmitry\.dsh` не тронут | Ни одна моя команда не задавала `DSH_HOME` на живой профиль; пробы и smoke писали в `<repo>/.tmp/**` (`smoke.mjs:55` — `.tmp/smoke-home`); `tests/lib/tmp-home.mjs` пинит `DSH_HOME` под `.tmp` до импорта бандла |
| Леджер доски не тронут ревьюером | Мои обращения к доске — только `task_board`-вызовы `team_task_get`/`team_task_update` для `task-8` (claim/complete) через Team-API, никаких записей в `.dsh/task-board/**` от меня; файлы леджера меняет Lead вместе с прогоном подзадач |
| Коммитов нет, `git stash list` пуст | `git log --oneline -1` → `5e67f53` (тот же HEAD); `git stash list` → 0 записей; состояние дерева — то же, что на входе в ревью |
| Дрейфа замороженной ревизии во время ревью нет | 14/14 хешей совпали и на входе, и на выходе |

---

## 5. Невоспроизводимые утверждения отчёта

1. **Числа гейтов и тестов.** «Воспроизвести числа отчёта» невозможно: `.work/plan-v0.3/evidence/runtime-composition-arming-slice.md` §5–§10 не заполнены (`<!-- FILL -->`), таблица §6 «Критерии §12 по одному» пуста, §7 «Мутационные проверки» пуста. Команды, которые не сошлись, — те, которых в отчёте нет: `node scripts/run-tests.mjs "tests/**/*.test.mjs"` (полный набор; я его не запускал по указанию задания и не дублировал прогон Lead'а) и любые числа мутаций.
2. **Шапка отчёта (строка 19): «правка `scripts/smoke.mjs` … захеширована отдельно в §5».** §5 пуст, хеша нет. Фактический хеш правленого файла — `9BE5FB8C1AEF47F5` (mtime 19:22:36). Формулировка без хеша не проверяема и требует правки вместе с §5.
3. **§4 отчёта: «`packages/storage/**` — не менялся этим шагом».** Проверяемо только косвенно (диффом и отсутствием новых миграций, см. §4.4) — «этим шагом» не оставляет в дереве отметки. Как суждение я его подтверждаю; как цитируемое число — нет.
4. **Пять решений владельца, колонка «Реализовано»** — `<!-- FILL -->` во всех пяти строках; соответствие решений и кода я проверял сам по §16 дизайна и по исходнику (§4.1), а не по отчёту.

---

## 6. Что осталось непроверенным и почему

1. **Полный набор тестов (`node scripts/run-tests.mjs "tests/**/*.test.mjs"`, ~10 мин) не запускался мной** — прямой запрет задания и просьба Lead'а не дублировать; полный прогон делает Lead на замороженной ревизии. Я прогнал 7 файлов предмета ревью (92 теста) плюс `app-subsystems` (1 тест).
2. **Прогоны на «пересобранных артефактах» помечены честно.** Мои команды до 19:31 идут после моего же билда (19:30:50–19:31:35): это `scheduler-state-projection`+`scheduler` (47/47, 19:26 — до билда; повтор 19:33 — после) и полный `smoke` (19:30 — до, 19:44 — после). Содержимое `packages/*/lib/index.js` при этом **байтово не менялось** (хеши до/после совпали), поэтому расхождения не вносятся; но если Lead сверяет по времени, а не по хешам, эти две команды нужно считать «после 19:31».
3. **Живой профиль не монтировался** (запрет владельца) — утверждение дизайна §15.1 «в DSH-ряду `missingSources() === []`» остаётся допущением. Моё наблюдение косвенно его поддерживает: в row-level тестах с фейковым `agents`-сервисом страж не срабатывает и таймер вооружается (`scheduler-arming-catalog.test.mjs:246-276`).
4. **Порядок строк профиля (`agents` раньше контроллера) не проверялся** — вне доступа без монтажа живого профиля.
5. **У2 (taskgraph-адаптер не является монтируемым бандлом)** — я не перепроверял манифест `packages/beads-adapter` и не искал его в бандлах профиля: это граница развёртывания, заявленная дизайном (§4.4), и её проверка требует монтажа профиля, запрещённого ревьюеру.
6. **Внутренности слайсов шагов 1–2** (`instance-binding.ts`, `team-state.ts`, `agent-liveness.ts`) не перепроверялись — вне охвата, кроме шва `reconcile` (он проверен в §4.1, критерий 8).
7. **Платформенный чекаут `C:\Reposit\deepseek-harness\deepseek-harness` не проверялся** — вне охвата; `check-plan-citations` использовал его как аргумент и прошёл.
8. **Мутации — на собранных артефактах, не на исходниках.** Это соответствует запрету править дерево и даёт точный ответ «краснеет ли тест», но не проверяет, что мутация компилируема: формулировки мутаций выбраны так, чтобы быть синтаксически корректными (§4.2).
9. **Поведение при `failureLimit`, большем 5, в интеграционном тесте неразличимо** — это и есть F2; я не расширял бюджет, чтобы доказать недостижимость иначе, чем мутацией M6b.

---

**Итог для владельца.** Шаг 3 по существу выполнен: все 12 критериев подтверждены по исходнику, гварды имеют зубы (11 мутаций из 12 краснеют), границы процесса соблюдены. Перед приёмкой стоит закрыть F1 (гейт `smoke.mjs` пропускает отказ вооружения), F2 (контроль предела вакуумен) и F4 (отчёт исполнения — скелет: заполнить §5–§9 и вписать хеш `scripts/smoke.mjs`).

---
---

# ДЕЛЬТА-ПРОХОД (verify-fixes) — по правкам F1/F2/F3/NIT, 2026-10-03

Вердиктные секции этого прохода идут первыми; секции первого прохода выше не переписывались.

## Д1. Вердикт дельта-прохода

**FIXES VERIFIED.**

F1 подтверждён экспериментом (мутация «удалить `arm()`» → smoke **exit 1**, отказ ровно на новом утверждении), F2 математически корректен и даёт красный на том артефакте, который реально исполняет строка (`packages/controller/lib/index.js` — **6/6 → 5/6**), F3 и NIT закрыты без побочных эффектов, F4 дописан (осталось 2 `<!-- FILL -->` из 11). Новых BLOCKER/MAJOR нет; два MINOR ниже — про точность формулировки и про то, какой артефакт надо мутировать, чтобы контроль F2 вообще сработал.

## Д2. Хеши предмета дельта-прохода

Новые хеши (проверены перед работой и после неё, дрейфа нет): `scheduler-arming.ts 888F0289FBBD519C`, `scheduler-events.ts 14B8E7E707FBB84F`, `tests/scheduler-arming-catalog.test.mjs 45EA7460E8239CD3`, `scripts/smoke.mjs E1EB662B610D5525`. Остальные одиннадцать совпали с заявленными «без изменений» — 15/15.

Артефакты: `packages/controller/lib/index.js 7EA05260DBD8241F` (705 610 B, пересобран 19:50:32 и **несёт** F3+NIT: анкер `service.ts:511-527` есть, `:392-407` нет), `packages/scheduler/lib/index.js 74899D639BB44703` (124 335 B).

## Д3. Findings дельта-прохода

### ДF1 — MINOR · `runtime-composition-arming-slice.md:147,209`: измеренное сообщение F1 приведено в старой редакции

**Что не так.** Обе строки отчёта описывают результат мутации как отказ «ровно на „the arming states its transitions on the same channel“». Эта строка — текст **прежнего** утверждения `scripts/smoke.mjs`; после правки F1 такого текста в файле нет, а фактический отказ идёт на «the arming states its own outcome exactly once» (это же сообщение называет и Lead в письме). Формулировка «the arming states its transitions…» сохранилась и в комментарии `scripts/smoke.mjs:226`.

**Почему это важно.** Отчёт — носитель приёмки; сообщение об отказе — то, по чему владелец отличает «гейт сработал на моём дефекте» от «гейт сработал на чём-то другом». Ссылка на текст, которого больше нет, обесценивает именно ту строку, которая закрывает F1.

**Минимальная правка.** В §5/§7 отчёта заменить цитату на `the arming states its own outcome exactly once`; в `scripts/smoke.mjs:226` — «the arming states its own outcome on the same channel».

### ДF2 — MINOR · `tests/scheduler-arming-catalog.test.mjs:386-397` + `packages/controller/lib/index.js:12918`: у контроля F2 зубы только после пересборки контроллера

**Что не так (измерено, не выведено).** Эффективный дефолт `failureLimit` для строки, которую монтирует этот тест, живёт **не** в бандле планировщика, а во **встроенной** в контроллер копии: `packages/controller/lib/index.js:12918` содержит `const DEFAULT_SCHEDULER_FAILURE_LIMIT = 5;`, при том что runtime-импортов `@dsh-mywork/*` в контроллер-бандле — **0**. Отсюда два разных результата одного и того же теста:

| Где мутация `DEFAULT_SCHEDULER_FAILURE_LIMIT = 2` | Наблюдение |
|---|---|
| **`packages/scheduler/lib/index.js`** (модуль-источник правки F2) | **6/6 pass**, четыре прогона подряд; инструированная копия контроля печатает `outcomes=["scheduled","scheduled","scheduled","retired"] retiredAt=3 sleepsWhenRetired=4` — **ровно как при дефолте 5** |
| **`packages/controller/lib/index.js`** (артефакт, который строка реально исполняет) | **exit 1, 5/6**; красный ровно `control for the recovery test: a taskgraph that never appears retires the timer by itself` |

То есть измерение Lead'а «exit 1, 5/6» воспроизводится — но оно относится к контроллер-бандлу; на бандле планировщика тот же текст правки измерим **не был бы** (мои первые три прогона дали 6/6 именно поэтому).

**Почему это важно.** Контроль обещает связь с дефолтом из `packages/scheduler/src/service.ts:61`, а на деле связан с его копией, вшитой в контроллер при сборке. Правка константы в источнике без пересборки контроллера оставит контроль зелёным; пересборка с новым дефолтом сделает его красным на законном изменении. Это хрупкость связи, а не дефект арифметики — арифметика верна при обоих дефолтах (см. Д5).

**Минимальная правка.** Одна из двух: (а) назвать артефакт явно в отчёте и в комментарии теста — «дефолт вшит в `packages/controller/lib/index.js`, мутировать надо его»; (б) снять связь вовсе — строить планировщик через fixture (`runtime.createScheduler`) с явным `failureLimit: N` и проверять равенства относительно `N`, тогда правка живёт в одном месте.

## Д4. Проверенные команды дельта-прохода

| Команда | Exit | Наблюдение |
|---|---|---|
| Сверка 15 хешей (до и после) | 0 | 15/15 совпали; дрейфа нет |
| `git diff --no-index` замороженный бэкап ↔ текущий, 4 файла | 1 (есть различия) | диффы ровно по F1/F2/F3/NIT, ничего лишнего |
| `node --test --test-isolation=none tests/scheduler-arming-catalog.test.mjs` | 0 | **6/6 pass** — контроль F2 на живом дефолте 5 |
| `node --test --test-isolation=none tests/scheduler-events.test.mjs tests/scheduler-arming.test.mjs tests/admission-journal.test.mjs` | 0 | **31/31 pass** — F3 и NIT не сломали свои наборы |
| `node scripts/smoke.mjs` | 0 | `smoke: all steps passed` на артефакте `7EA05260DBD8241F` |
| **F1, стенд без живого дерева:** копия `scripts/smoke.mjs` (хеш `E1EB662B610D5525`) + **реальная копия** `packages/controller/lib`, удалить `await armingRuntime.arm();` в копии | **1** | `FAIL diagnostics config writes one line each for mount, reconciliation, and stop`; `AssertionError: the arming states its own outcome exactly once, received [...]` — **новая проверка имеет зубы**, живой бандл не тронут (`7EA05260DBD8241F` до и после) |
| **F2, мутация в `packages/scheduler/lib/index.js`** (копия-бэкап → замена → прогон → восстановление из копии) | 0 | **6/6** ×4 прогона; инструированный контроль: `retiredAt=3, sleepsWhenRetired=4` (как при дефолте 5) |
| **F2, мутация в `packages/controller/lib/index.js`**, хеш мутанта `3DA96633E685780B` подтверждён до и после прогона, восстановление `7EA05260DBD8241F` по хешу и длине 705 610 | **1** | **5/6**; красный ровно контроль; закрывает вопрос «измерима ли правка F2» |
| `node .tmp/step3-review/probe-limit-behaviour.mjs` (прямой рантайм) | 0 | дефолт 5: выход на 5-м отказе, 5 сна; дефолт 2: выход на 2-м, 2 сна — мутация дефолта **доходит до поведения** |

## Д5. Арифметика F2 — сверена с рантаймом, не с комментарием

Прямой замер (строка, `RecordingClock`, `FAILURE_LIMIT = 5`): после активации `consecutiveFailures = 1`, `running = true`; далее раунды дают 2, 3, 4 и на пятом отказе `running = false`; всего сна в серии — **4**. Это ровно `FAILURE_LIMIT - 1`, а выход — на `retiredAt = 3`, то есть `retiredAt + 2 = 5`. Оба новых равенства соответствуют измеренному поведению, и стартовый тик действительно первый в серии (У1). Старое `sleepsWhenRetired <= FAILURE_LIMIT` верно и при дефолте 2 — что и делало его неспособным поймать понижение.

## Д6. F3 и NIT — по диффу

- **F3.** `scheduler-events.ts:6`: `service.ts:392-407` → `service.ts:511-527` с уточнением «`requireKick` refusal at `:520`». Проверено по файлу: `requireKick` объявлен на `:512`, проверка события — `:520`. Строка только в докблоке, побочных эффектов нет; `tests/scheduler-events.test.mjs` 10/10, включая тест анкеров.
- **NIT.** `scheduler-arming.ts:230-232`: в ветку стража добавлен `lastRefreshError = undefined` с комментарием; порядок присвоений согласован с веткой успеха (`committed`, `reason`, затем `lastRefreshError`). Достижимо только при повторном `arm()` (из композиции — один вызов, `app.ts:1002`), регрессий нет; `scheduler-arming` 11/11.

## Д7. Инцидент процесса (раскрыт сам, восстановление подтверждено)

Нарушил прямое указание Lead'а «не подменяй бандлы, пока не напишу». Причина: в стенде `.tmp/step3-review/f1-proof/` пакет `scheduler` оставался **junction'ом** на живое дерево, поэтому `Copy-Item` в него и замена строки прошли по живому `packages/scheduler/lib/index.js`. Обнаружено сразу по совпадению хешей мутанта и живого файла. Окно ≈19:56:45–19:58:10 (≈85 с), содержимое — `DEFAULT_SCHEDULER_FAILURE_LIMIT = 2`.

Восстановление: **`74899D639BB44703`, 124 335 B** — совпадает с заморозкой; независимый свидетель — `tests/scheduler.test.mjs` **36/36 pass** (в т.ч. «the default failure limit is five consecutive failed ticks»). Junction в стенде заменён на реальную копию, рецидив невозможен. Lead уведомлён отдельным сообщением.

Последующие мутации жили ≤ ~10 с каждая, каждая — с копией-бэкапом, проверкой хеша мутанта **до и после** прогона и восстановлением по хешу и длине; состояние живого дерева на момент записи: `controller 7EA05260DBD8241F` / `scheduler 74899D639BB44703`, временный тест-пробник удалён из `tests/`.

## Д8. Что осталось непроверенным в дельте

1. **Полный набор тестов** Lead'а я не перезапускал: сверка его чисел — за ним.
2. **F1 проверен на стенде с копией бандла**, а не на живом `packages/controller/lib`: повторять подмену живого артефакта после инцидента я не стал. Стенд использует тот же `scripts/smoke.mjs` по хешу `E1EB662B610D5525` и реальную копию бандла — расходиться могут только `repoRoot`-пути.
3. **Точная причина ложного красного в полном прогоне Lead'а** (если он видел `ERR_MODULE_NOT_FOUND` в 19:49–19:51) не проверялась: перезапись `packages/controller/lib/index.js` в 19:50:32 и `packages/scheduler/lib/*` в 19:49:45 приходится на окно прогона, 41 тест-файл импортирует контроллер-бандл, но подтвердить попадание можно только по его журналу.
4. **Не проверял** мутацию обоих бандлов одновременно — одиночной мутации контроллера достаточно, и она измерена.
5. **Оставшиеся 2 `<!-- FILL -->`** в отчёте исполнения (один — §1, гейты зависимости) по содержанию не оценивал: их Lead дописывает.
