# Шаг 5 · W-RECON — рипер аренд и §49-реконсиляция: отчёт исполнителя

- **Карточка:** `team_task_get task-1` (шаг 5 кампании Runtime Composition, `E-46`).
- **Канон:** `.work/plan-v0.3/evidence/runtime-composition-recovery.md` §4.1, §5, §6, §7, §10.1, §11, §12 (читано по якорям).
- **Ветка/дерево:** `main` `5e67f53` + незакоммиченные слайсы шагов 1–4 (чужая работа; не тронута, не закоммичена).
- **Статус:** `READY_FOR_REVIEW` (редакция 2 — после правки Lead'а от 2026-10-04: второй путь через `settle` + dep `epoch`).

## 1. Что сделано

1. `packages/execution/src/reconcile.ts` — реализация `createReconciler(deps)`; экспортируемые имена и сигнатуры §10.1 сохранены (`RecoveryEntry`, `RecoveryAttention`, `RecoveryOutcome`, `ReconcilerDeps`, `ClaimReconciler`, `createReconciler`) плюс **аддитивный** `ReconcilerDeps.epoch?: () => number | undefined` (по правке Lead'а). Форма `{operations, leases}` повторена локально; `@dsh-mywork/lease` не импортируется.
2. `tests/recovery-scenarios.test.mjs` — **девять** тестов: восемь сценариев §49 на реальной саге и реальном сторе (как в каноне) плюс сценарий массового пути, который запросил Lead. У каждого теста положительный **и** отрицательный контроль.
3. Этот отчёт.

### Поведение прохода

- **Порядок: сначала живые попытки, потом открытые саги.** Одно чтение часов и одно чтение epoch на весь проход.
- Живая попытка: `leaseExpiresAt > now` ⇒ `skipped`/`lease-live` (живость **не спрашивается**); иначе `liveness?.(agentId) === undefined` ⇒ `skipped`/`liveness-unknown`, попытка не тронута; иначе аренда снимается одним из двух путей, и в `attention` появляется запись с `reason: 'lease-lost-without-successor'`.
- **Два пути снятия аренды (правка Lead'а, §4.1 канона):**
  - сага **открыта** (её `operationId` есть в `openIntents`) ⇒ `saga.revoke({operationId, action: 'revoke', decision})`; в строке попытки — `state: 'revoked'`;
  - сага **терминальна** (в `openIntents` её нет — массовый случай: штатно заклеймленная задача, воркер которой умер после §9 шага 5) ⇒ `saga.settle({authority, to: 'timed-out', meta})`; в строке попытки — `state: 'timed-out'`. Если `epoch()` вернул `undefined` ⇒ `skipped`/`epoch-unavailable`, **ничего** не меняется: значения, которого у прохода нет, он не выдумывает.
- Открытые саги доводятся `saga.recover({operationId, action: 'recover', decision})`; `ok` ⇒ `recovered` (в `why` — терминальное состояние, которое вернула сага); `ok:false` ⇒ `refused` с `error.code`, **без исключения**, проход продолжается.
- `operations` = саги, доведённые вызовом `recover`; `leases` = попытки, у которых аренда снята любым из двух путей (сага, снятая через свою аренду, учтена один раз — в `leases`).
- Брошенное исключение не превращается в `refused`: `ok:false` — ответ, throw — незавершённый вызов. Задокументировано в модуле.
- Литералы действий — типизированные константы из контракта (`const RECOVER: ClaimRecoveryAction = 'recover'`), а не строки по месту.

## 2. Изменённые файлы

| Файл | Строк | SHA256 | Что |
|---|---|---|---|
| `packages/execution/src/reconcile.ts` | 416 | `71B025070868E53656B19BAFEE6ABF15237B5B3D246F97FF45C110E4825D6286` | реализация (было: скелет, 109 строк) |
| `tests/recovery-scenarios.test.mjs` | 963 | `81B4DF8063A968065702E5F27F76ACCAD37058DB7CA5A7D017282B09B3427D6E` | новый набор, 9 тестов |
| `.work/plan-v0.3/evidence/step5-recon-report.md` | — | — | этот отчёт |

`packages/execution/src/index.ts:73-79` уже экспортировал `createReconciler` (поставил Lead) — **не правился**. Scratch: `.tmp/step5/probe-order.mjs`, `.tmp/step5/probe-settle.mjs`, `.tmp/step5/probe-mass.mjs`.

## 3. Команды и наблюдения

| Команда | exit | Наблюдение |
|---|---|---|
| `node node_modules\typescript\bin\tsc --noEmit -p packages\execution\tsconfig.json` | 0 | пакет `execution` компилируется (в т.ч. без приведения типов: ветка `settle` сужена структурно) |
| `node ..\..\scripts\with-build-lock.mjs build node ../../node_modules/tsdown/dist/run.mjs` (из `packages/execution`) | 0 | `lib\index.js` собирается; тесты читают собранное |
| `node --test --test-isolation=none tests/recovery-scenarios.test.mjs` | 0 | **pass 9 / fail 0** |
| `node --test --test-isolation=none tests/claim-saga.test.mjs` | 0 | **pass 32 / fail 0** (регрессия шага 4) |
| `node --test --test-isolation=none tests/lease.test.mjs` | 0 | **pass 25 / fail 0** (регрессия аренды) |
| `node --test --test-isolation=none tests/boundaries.test.mjs` | 0 | **pass 31 / fail 0**; границы `packages/execution/src/**` (`:504-553,564`) соблюдены: только `./*`, `contracts\|core\|evidence\|storage`, `node:crypto`; `@dsh-mywork/lease` не импортирован |
| `node .tmp\step5\probe-order.mjs` | 0 | порядок прохода: `recover: recovered` → `revoke after recover: TASK_CONFLICT / claim-settled` → `live attempts left: 1` |
| `node .tmp\step5\probe-settle.mjs` | 0 | epoch в `meta`: `4` (текущая власть) → **`LEASE_LOST`**, живых 1; `3` (эпоха попытки) при `authority = 4` → **ok**, `state: 'timed-out'`, `settled_at: 6001`, живых 0, интент остался `completed` |
| `node .tmp\step5\probe-mass.mjs` | 0 | массовый путь на реальной саге: `leases 1`, запись `revoked/agent-gone` для `op-1` и `refused/CONTRACT_MISMATCH` для попытки без саги; строка попытки `timed-out` |

Репозиторный `corepack pnpm -r run typecheck` в редакции 1 был красным **только** в `packages/controller/src/app.ts` (W-LIFE, в работе: TS6133/TS2741); мой пакет и 14 других зелёные. Повторно не запускался (чужая незавершённая правка в дереве).

Не запускались (гейты Lead'а): полный набор, `scripts/smoke.mjs`, `check-plan-citations.mjs`, `run-counter.mjs`, мутационные проверки.

## 4. Две пробы, определившие реализацию (важно для приёмки)

### 4.1. Порядок прохода: сначала аренды

`revoke` отказывает саге в терминальном состоянии (`claim-settled`), а `recover` ветки `complete` доводит `attempted → recovered`, **оставляя попытку живой** (`service.ts`; подтверждено `tests/claim-saga.test.mjs:648`). Проба `.tmp/step5/probe-order.mjs`:

```
claim state: attempted
recover: recovered
revoke after recover: TASK_CONFLICT / claim-settled
live attempts left: 1
```

При порядке «сначала саги» живая попытка открытой саги оказывается за терминальным интентом: слот не освобождается, эскалации нет. Пин в тестах: `(h)` — доска отвечает после первой ошибки (`projections === 1`), но аренда снята первой, а интент `op-2` заканчивается `revoked`, не `recovered`.

### 4.2. Epoch в `settle`: `authority` — текущая власть, `meta` — эпоха попытки

`settle` сверяет `meta.controllerEpoch` с эпохой попытки **на равенство** (`assertControllerEpoch`, `core/src/guards.ts:117-132`), а `authority.controllerEpoch` в проверке владения не участвует. Проба `.tmp/step5/probe-settle.mjs` на реальной саге:

```
meta.controllerEpoch = 4 (current leadership): LEASE_LOST / ; live after that: 1
meta.controllerEpoch = 3 (attempt own), authority = 4: completed
  live after that: 0
  raw row: {"state":"timed-out","settled_at":6001,"controller_epoch":3}
  intent:  {"state":"completed","decided_by":null}
```

Значит, снипет правки Lead'а выполним буквально (`authority.controllerEpoch = epoch()`), но `meta.controllerEpoch` обязан нести **эпоху попытки**: с текущей эпохой массовый случай получает `LEASE_LOST` и не освобождает ничего. Реализовано так; настоящий гвард против «задачу забрал другой воркер» — `expectedFence`, который сверяется с fence **задачи** (`STALE_FENCE` до любой записи). Это единственное отступление от буквы правки, и оно вынуждено кодом; в модуле объяснено на месте вызова.

## 5. Evidence по критериям

| Критерий §11 | Тест | Наблюдение (сырые факты, не отчёт прохода) |
|---|---|---|
| **1.** Рипер видит часы и освобождает слот | `(c)`, `(b)`, `(i)` | открытая сага: `settled_at` = часы прохода, живых 1 → 0, тот же `INSERT` второго живого attempt **отвергнут SQLite до прохода и принят после**; терминальная сага (массовый путь): `settled_at` записан, `state: 'timed-out'`, `liveAttempts('W-1')` больше не содержит попытку |
| **2.** Эскалация называет причину из каталога | `(b)`, `(i)` | `attention[0].reason === 'lease-lost-without-successor'` ∈ `contracts.NEEDS_ATTENTION_REASONS`; `detail` называет попытку, вердикт живости и механизм (`revoked` / `settled as timed-out`) |
| **3.** Автоперезапуска нет | `(b)`, `(h)` | строк `attempt` у задачи столько же; дельта счётчика запусков `graph.claimAttempts` **ровно 0** и дельта строк `attempt` **ровно 0**; позитивный контроль — прямой `claim` даёт **ровно +1** |
| **4.** Неизвестная живость не трогает попытку | `(b)`, негативный контроль | предикат **вызван** (`asked === ['Neo-1']`), запись `skipped`/`liveness-unknown`; `settled_at` NULL, живых 1, состояние и ревизия задачи не изменились, интент остался `attempted`, `attention` пуст |
| **5.** Идемпотентность рипера | `(h)`, `(i)` | второй проход: `operations 0 / leases 0`, `attention` пуст, строки `attempt` **побайтово** те же, состояния интентов те же, дельта переходов графа 0; на массовом пути — тоже `leases 0` |
| **14.** Радиус поражения ограничен | `git status --short` | мои пути — только два новых файла (`?? packages/execution/src/reconcile.ts`, `?? tests/recovery-scenarios.test.mjs`) плюс отчёт; ни коммитов, ни stash/checkout; новой миграции нет; модельных вызовов и сессий нет |

Дополнительно (правка Lead'а): тест `(i)` доказывает **типизированный отказ без исключения** на пути аренды — попытка с `operation_id`, которой нет ни у одной саги, даёт `refused`/`CONTRACT_MISMATCH`, не роняя проход и не мешая соседнему `settle`.

## 6. Ограничения (честно, включая непроверенное)

1. **`epoch` обязан быть прокинут композицией.** Без `deps.epoch` массовый путь инертен: каждая терминальная сага даёт `skipped`/`epoch-unavailable` и ничего не меняет (это и есть негативный контроль теста `(i)`). W-LIFE должен прокинуть `() => runtime?.info().epoch` — иначе критерий 1 выполняется только для открытых саг.
2. **`meta.controllerEpoch` несёт эпоху попытки, а не текущую** (§4.2). Это вынуждено равенством в `assertControllerEpoch`; если Lead хочет, чтобы проход говорил от текущей эпохи, нужна правка `service.ts` (файл W-LATE) — например, «эпоха не новее текущей» вместо равенства. Сам не правил.
3. **`attention` пока никем не потребляется.** Переход задачи в `needs-attention` — акт вызывающего (композиция, W-LIFE), вне моей зоны записи. Доказано «эскалация называет причину из каталога», но **не** «задача оказалась в `needs-attention`».
4. **`entries` и `attention` не публикуются** — по §6 их видит только этот слой; форма отчёта хука (`{operations, leases}`) не расширяется. Проверка формы — за W-LIFE/Lead.
5. **Тестов девять, а не восемь.** Восемь сценариев §49 из канона сохранены; девятый — сценарий массового пути, запрошенный Lead'ом. Пин `21-STEPS-execution.md:170` («`pass 8 / fail 0`») этой правкой перекрыт осознанно.
6. **Memory (ж) — только проверка политики.** Фабрика памяти не скомпонована ни в `controller`, ни в `execution` (канон §14.5), поэтому доказано: (i) проход не читает память (счётчики spy = 0 при положительном контроле: тот же spy вызывается напрямую и даёт 1), (ii) у отчёта нет канала для memory-наблюдения (ровно 4 поля; в каталоге причин нет memory-причины), (iii) политика явная: `optional` → `degraded: true` + диагностики `disabled`/`degraded` и пустой список, `optional: false` → типизированный отказ. Поведения «восстановления памяти» не проверялось — такого пути не существует.
7. **Счётчик «запусков рантайма» — прокси.** В рипере нет порта рантайма (по контейну), поэтому запуск измеряется двумя независимыми счётчиками: входы `graph.claim` (единственный вызов, начинающий исполнение) и новые строки `attempt`. Оба — точные дельты с позитивным контролем.
8. **Отказы графа/доски инжектируются в фейковом графе**, а не в реальном адаптере; коды отказов реального `bd` покрыты `tests/claim-saga.test.mjs`, не мной.
9. **Не проверено (гейты Lead'а):** полный набор, `smoke`, мутационные проверки §12, `check-plan-citations`, `run-counter`, репозиторный `typecheck` целиком (в редакции 1 он был красным только в `packages/controller/src/app.ts` — файл W-LIFE в работе).
10. **Наблюдение по радиусу (не мои файлы):** в дереве изменены `packages/storage/src/{index,sql,store}.ts` и `packages/contracts/src/board.ts`. §11 критерий 14 говорит «`packages/storage/**` не тронуты» — вероятно, это чужая правка шага 5; фиксирую факт для Lead, не проверяя и не правя.

## 7. Статус

`READY_FOR_REVIEW` — реализация и девять тестов на месте: точечный набор `pass 9 / fail 0`, регрессии `claim-saga 32/0`, `lease 25/0`, границы `31/0`, пакет компилируется и собирается. Оба пути снятия аренды покрыты сырыми фактами БД; ограничения §6 названы явно, включая непроверенное. Приёмка (критерии 1–5, 14) и мутационные проверки §12 — за Lead'ом.
