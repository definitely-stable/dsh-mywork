# Шаг 5 · W-STALL · E-47 — детектор застреваний и общий эскалатор (§50)

- **Карточка:** `task-3` (доска DSH, слот **W-STALL**), кампания Runtime Composition, шаг 5.
- **Режим:** execute (автор). Вердикт отчёта — `READY_FOR_REVIEW`.
- **База:** `main` HEAD `5e67f53`, рабочее дерево грязное — незакоммиченные слайсы шагов 1–4 (чужая работа). Коммитов, push, stash не делалось; `git` — только на чтение.
- **Мои пути записи (и только они):** `packages/execution/src/stall.ts`, `tests/stall-detection.test.mjs`, `.work/plan-v0.3/evidence/step5-stall-report.md`. Scratch — `.tmp/step5/stall/**`.
- **Чужие файлы не тронуты:** `packages/contracts/src/board.ts`, `tests/board.test.mjs`, `packages/execution/src/index.ts` (barrel) — правки Lead'а; `packages/execution/src/store.ts`, `schema.ts`, `service.ts`, `review-queue.ts`, `reconcile.ts` — только чтение.

## 0. Проверка зависимости

| Условие | Доказательство |
|---|---|
| Замороженный канон прочитан по якорям | `runtime-composition-recovery.md` §4.2 (`:66-71`), §5 решение 3 (`:103`), §6 (`:110-117`), §7 п.3–4 (`:124-125`), §10.3 (`:208-273`), §10.5 строка W-STALL (`:309`), §10.6 (`:320`), §11 критерии 6–10 (`:336-340`), §12 (`:349-363`), §14 п.1 и п.3 (`:386`, `:388`) |
| Канон не разъехался с моей работой | §10.3 обновлён Lead'ом **один раз, по ходу работы и явно**: эскалатор принимает `StallEscalationRequest[]` (общий вид с `RecoveryAttention` рипера), `StallEscalationOutcome.attemptId` стал опциональным. Файл и тесты приведены к обновлённой форме; §4.2 (условие находки), §5 решение 3 (дедуп состоянием графа), критерии 6–10 — без изменений |
| Значение каталога уже в дереве (Lead) | `packages/contracts/src/board.ts:372` (union), `:383` (восьмой элемент `NEEDS_ATTENTION_REASONS`); пин `tests/board.test.mjs:603-616` обновлён осознанно 7→8 |
| Границы пакета | `packages/execution/src/stall.ts` импортирует ровно `@dsh-mywork/contracts` (значение `ATTEMPT_ACTIVE_STATES` + типы) и `@dsh-mywork/evidence` (**строго** `import type`); `./*` не понадобился. Ни `node:*`, ни `@dsh-mywork/lease` (`tests/boundaries.test.mjs:504-553,564`) |
| Живые попытки и их состояния | чтение якорей: `schema.ts:61-62` (`ATTEMPT_STATE_CHECK`), `contracts/src/attempt.ts:61-77` (`ATTEMPT_ACTIVE_STATES` / `ATTEMPT_TERMINAL_STATES`), `store.ts:111-126` (`toAttempt`), `:400-410` (`listLiveAttempts`, `settled_at IS NULL`) |
| Путь перехода и его дедуп | `core/src/task.ts:50-67` (`TASK_TRANSITIONS`: у `needs-attention` нет self-edge), `review-queue.ts:1623-1639` (`moveTask`: `get` → `transition({expectedRevision})`), `:498-509` (`AttentionRequest`) |

**Одно решение по ходу, названное явно:** тип `AttemptRecord` импортирован из `@dsh-mywork/contracts` (`claim.ts:256`), а не из `./store.ts`. Причина: `store.ts` ввозит его как тип и **не** ре-экспортирует (`store.ts:19-35`), а его собственный `listLiveAttempts` (`:401`) возвращает ровно этот контрактный тип. Ре-экспорт потребовал бы правки `store.ts` — файла вне моей карты владения (§10.6). Сигнатура §10.3 (`attempts: readonly AttemptRecord[]`) исполнена буквально.

## 1. Что сделано

`packages/execution/src/stall.ts` (419 строк, скелет заменён целиком, все замороженные имена сохранены):

| Точка | Что | Где |
|---|---|---|
| `STALL_REASON` | `NeedsAttentionReason` (тип — гвард: значение обязано быть в каталоге) | `:37` |
| `DEFAULT_STALL_AFTER_MS` | `30 * 60 * 1000` | `:40` |
| Активные состояния | чтение каталога `ATTEMPT_ACTIVE_STATES` → `ReadonlySet`, без второго списка литералов | `:49` |
| `liveStallAttempts` | `AttemptRecord[] → StallAttemptObservation[]`: отбрасываются `settledAt !== undefined` **и** терминальные состояния; порядок входа сохраняется (сортировку владеет детектор) | `:130-148` |
| `detectStalls` | чистая: `now` и `stallAfterMs` только из входа; `lastActivityAt = MAX(lastEventAt) ?? createdAt`; находка ⟺ активное состояние **и** `silentForMs > stallAfterMs` (строго); `leaseExpired = leaseExpiresAt <= now` — поле отчёта, не условие; сортировка по `attemptId` сравнением кодовых единиц (не `localeCompare`); результат `Object.freeze` | `:158-167` (MAX по попытке), `:183-209` |
| `StallEscalationRequest` + `stallEscalationRequest` | общий минимальный запрос (§10.3 обновлён); фразу «produced no activity for N ms…» строит **адаптер детектора**, а не эскалатор | `:222-247`, `:314-317` |
| `createStallEscalator` | на запрос: свежий `graph.get(taskId)` → `transition({to:'needs-attention', expectedRevision, meta})`; `meta` = `{operationId, correlationId, reason: request.reason, detail: request.detail, attemptId?}`; исходы `escalated`/`already`/`refused`+`code`/`unavailable`; наружу не выходит ни одно исключение (внешний `try` — только на неожиданный бросок) | `:347-431` |

Два свойства, которые держат дедуп (§5 решение 3), а не обещание: (1) задача, уже стоящая в `needs-attention`, даёт `already` **до** любой записи — дедупликация живёт здесь; (2) переход несёт `expectedRevision` прочитанной ревизии, поэтому задача, уехавшая между `get` и `transition`, получает типизированный отказ `STALE_REVISION`, а не затирание. **Таблица переходов графа в этом не участвует:** продакшн-порт `BeadsTaskGraphAdapter.transition` (`beads-adapter/src/adapter.ts:584-619`) её не читает — его гварды ревизия и `--if-status`, и повторный переход в тот же статус он **допускает** (§4.2, §14.8, уточнено независимой фальсификацией). Поэтому эскалатор обязан не просить вторую запись; тест (ж) проверяет это по числу команд, а не по отказу графа (отказ там даёт **двойник**, более строгий, чем продакшн-порт — см. F1, §7).

Композиционная сноска (не моя зона, но важна стыковкой): `escalate` **никогда** не бросает, поэтому счётчик `failures` в `StallDetectionSnapshot` (§10.4) не может вырасти из его исходов — отказ графа приходит как `refused`/`unavailable`; `failures` остаётся за неожиданным броском в теле тика (`app.ts`, W-LIFE). `unavailable` = порт графа не разрешился (в т.ч. `get` бросил) **или** адаптер ответил без §42-кода; `refused` = ответ с кодом.

## 2. Файлы

| Файл | Состояние | Предмет | SHA256 (16) |
|---|---|---|---|
| `packages/execution/src/stall.ts` | `??` новый, 431 строка (**R2**, после F1) | замороженный §10.3 + `liveStallAttempts` | `F062D5924925B3E8` |
| `tests/stall-detection.test.mjs` | `??` новый, 609 строк (**R2**, после F1) | семь сценариев `E-47` (а)–(ж) | `FB820F14E148C2E2` |
| `.work/plan-v0.3/evidence/step5-stall-report.md` | новый | этот отчёт | — |
| `.tmp/step5/stall/stall-run.txt`, `board-run.txt` | scratch (gitignored) | сырые прогоны §3 | — |

Тесты читают **собранный** `packages/execution/lib/index.js` (как потребитель), поэтому после правки исходников пакет пересобран; в артефакте проверены все шесть имён: `STALL_REASON=string` (`attempt-stalled`), `DEFAULT_STALL_AFTER_MS=number`, `detectStalls=function`, `liveStallAttempts=function`, `stallEscalationRequest=function`, `createStallEscalator=function`; в `lib/index.d.ts` — `interface StallEscalationRequest { taskId; attemptId?; reason: NeedsAttentionReason; detail }` и `interface StallEscalationOutcome { attemptId?; … }`.

### Что доказывает каждый из семи тестов

- **(а)** `an attempt silent past the threshold is found, in id order, and escalated` — вход намеренно не отсортирован (`A-2`, `A-1`), выход `['A-1','A-2']`; `lastActivityAt` без audit-строки = `createdAt`; **обе** попытки — находки, хотя у одной аренда истекла (`leaseExpired: true`), а у другой текущая (`false`) ⇒ истечение аренды не условие; повторный вызов `deepEqual` первому, список заморожен; `now` из входа (`silentForMs` растёт вместе с `now`); затем реальные переходы двух задач с проверкой `moves` и состояний.
- **(б)** `the reason comes from the catalogue rather than from the call site` — `STALL_REASON === 'attempt-stalled'` и он в `NEEDS_ATTENTION_REASONS`; `stallEscalationRequest` штампует причину и фразу про тишину; `meta.reason` = каталожное значение, `meta.attemptId = 'A-1'`, `meta.detail` **равен тексту запроса** (не переписан эскалатором); отдельно — запрос рипера `{reason: 'lease-lost-without-successor'}` **без** `attemptId`: в `meta` именно эта причина (`notEqual(STALL_REASON)`), `detail` из запроса, ключа `attemptId` нет (`Object.hasOwn === false` и в `meta`, и в исходе).
- **(в)** `the catalogue grew by exactly one value, appended after the previous seven` — семь прежних значений выписаны литералами в прежнем порядке, `deepEqual` с `[...before, 'attempt-stalled']`, длина `8`, дублей нет, новое значение не совпадает ни с одним прежним.
- **(г)** `the stall path calls no model port, and the same double records a call` — фейк модельного порта (`Proxy`) отдан эскалатору лишней зависимостью; после двух прогонов `reads === []` и `calls === []`; **положительный контроль**: тот же фейк записывает вызов (`complete` → `calls.length === 1`), а ловушка на неожиданное чтение срабатывает (`listModels` → бросок, `reads === ['listModels']`). Плюс текстовый скан `stall.ts` по четырём именам (`ModelCatalogPort`, `listModels`, `AgentRuntimePort`, `BudgetLedger`), каждое из которых сначала найдено в своём файле-носителе (`contracts/src/model-catalog.ts`, `agent-runtime.ts`, `budget.ts`) — скан не может пройти вакуумно.
- **(д)** `the detector spends no attempt budget, and the mapper drops what is not live` — маппер: `settledAt` при живом состоянии и терминальные состояния без `settled_at` отброшены, остались `['A-1','A-5']`, набор полей наблюдения — ровно семь; счётчик бюджета после полного «детект → эскалация» = `0`, чтений методов бюджета нет; **положительный контроль**: `consume()` двигает счётчик в `1`.
- **(е)** `a fresh attempt and one with activity inside the window are not escalated` — свежая попытка (`createdAt = now - 1`) и попытка с событием **ровно** на пороге не находки (сравнение строгое), событие на 1 мс старше порога — находка с `lastActivityAt` из журнала; `stallAfterMs: 2 * THRESHOLD` гасит тот же вход, `DEFAULT_STALL_AFTER_MS = 1800000` гасит его же ⇒ порог берётся из опции/дефолта, а не из константы в теле; эскалация даёт ровно один переход.
- **(ж)** `a repeated run reports already, and a moved task is refused rather than overwritten` — первый прогон `escalated` с `expectedRevision = 7`; второй `already`, `commands.length === 1`, `moves === ['needs-attention']`, в графе ровно одно состояние; **контроль двойника**: прямой `transition` в то же состояние отвергнут **двойником** (`TASK_CONFLICT` — двойник читает каталог и потому строже продакшн-порта, который повтор допускает; дедуп держит вызывающий — см. F1, §7); гонка (`raceOnNextRead`: между `get` и `transition` ревизия уехала 7→8) даёт `refused` с кодом `STALE_REVISION`, состояние и ревизия конкурента не затёрты, все записи эскалатора несут `expectedRevision`; **положительный контроль** — следующий прогон с прочитанной ревизией снова `escalated`; и два пути «записи не будет»: неносмонтированный граф (`get` бросил) ⇒ `unavailable`, адаптер без §42-кода ⇒ `unavailable` с текстом адаптера в `detail`.

## 3. Команды → exit → наблюдение

| Команда | exit | Наблюдение |
|---|---|---|
| `cd packages\execution; corepack pnpm run typecheck` (`tsc --noEmit -p tsconfig.json`) | `0` | без вывода, ошибок нет (прогнан до и после смены подписи эскалатора) |
| `node --test --test-isolation=none tests/stall-detection.test.mjs` | `0` | `tests 7 / pass 7 / fail 0` (0.07 s); повторено после пересборки barrel'а с `stallEscalationRequest` |
| `node --test --test-isolation=none tests/board.test.mjs` | `0` | `tests 24 / pass 24 / fail 0` — пин каталога `:603-616` (7→8) зелёный |
| `node -e "import('…/packages/execution/lib/index.js')…"` | `0` | шесть публичных имён на месте, `STALL_REASON value=attempt-stalled` |
| `Select-String packages\execution\src\stall.ts …` | `0` | импорты: только `@dsh-mywork/contracts` и `import type … @dsh-mywork/evidence` |
| **сборка `packages/execution`** (R1) | `0` | выполнена **Lead'ом** под `scripts/with-build-lock.mjs` (три писателя собирают один пакет): `✔ Build complete`, exit 0; в R1 я сборку не запускал, чтобы не пересекаться по локу |
| `cd packages\execution; node ..\..\scripts\with-build-lock.mjs execution node ../../node_modules/tsdown/dist/run.mjs` (R2, после F1) | `0` | `✔ Build complete in 35103ms`, 4 файла, `lib\index.js` 322.01 kB; сборка сериализована локом, см. §7 |
| `cd packages\execution; corepack pnpm run typecheck` (R2) | `0` | без вывода, ошибок нет |
| `node --test --test-isolation=none tests/stall-detection.test.mjs` (R2) | `0` | `tests 7 / pass 7 / fail 0` |
| `node --test --test-isolation=none tests/board.test.mjs` (R2) | `0` | `tests 24 / pass 24 / fail 0` |
| `node -e "…import(lib/index.js)…"` (R2) | `0` | API и арности не изменились: `detectStalls=1`, `liveStallAttempts=1`, `stallEscalationRequest=1`, `createStallEscalator=1`, `escalate=1`, `STALL_REASON=attempt-stalled`, `DEFAULT_STALL_AFTER_MS=1800000` |

Гонка сборки, названная явно: между моим первым прогоном и прогоном после смены подписи Lead пересобирал пакет (`clean: true`), и в момент проверки `lib/index.js` не существовал — это ожидание лока, а не дефект; прогоны после `Build complete` зелёные.

## 4. Evidence по критериям §11 (6–10) и §10.5

| Критерий | Где доказано |
|---|---|
| **6.** Детектор — чистая функция; сортировка по `attemptId`; `now`/`stallAfterMs` только из входа | (а): неотсортированный вход → `['A-1','A-2']`; повторный вызов `deepEqual`; `later.silentForMs = now + 10·T − createdAt`; список заморожен. (е): порог из опции и дефолт |
| **7.** Дешёв, бюджет не тронут: 0 вызовов модельного порта при положительном контроле; счётчик бюджета не меняется | (г): `calls === []`, `reads === []`, затем тот же фейк пишет вызов и ловушка срабатывает; скан источника по 4 именам с носителями. (д): `budget.spent === 0`, `budget.reads === []`, затем `consume() → 1` |
| **8.** Свежесть защищена; порог из опции | (е): свежая (`now-1`) и «ровно на пороге» — не находки; событие на 1 мс старше — находка; `2·T` и дефолт гасят вход; `DEFAULT_STALL_AFTER_MS = 30·60·1000` |
| **9.** Дедуп наблюдаем: второй прогон `already`, в графе одно состояние | (ж): `escalated → already`, `commands.length === 1`, `moves.length === 1`, `state === 'needs-attention'`; плюс `refused/STALE_REVISION` при уехавшей ревизии и `unavailable` без графа |
| **10.** Каталог расширен аддитивно (7 прежних + 8-й) | (в) в моём наборе + регрессия `tests/board.test.mjs` 24/24 (пин `:603-616`) |
| **§10.5 (а)–(ж)** | семь тестов названы построчно в §2 выше; каждый сценарий канона — один `test(...)`, номера строк (R2): `:255`, `:313`, `:368`, `:390`, `:437`, `:482`, `:524` |

Предсказание чувствительности к мутациям §12 (мутации — зона Lead'а, я их не запускал): «Порог → 0» краснит (е) (`wide`/`byDefault` перестанут быть пустыми), «добавить чтение модельного порта» краснит (г) (`reads`/`calls` или скан источника), «убрать `expectedRevision` из перехода» краснит (ж) (`refused`/`undefined`-проверка и `state === 'executing'` после гонки), «убрать `stallAfterMs`» краснит (е), «заменить каталожную причину литералом» краснит (б) в части `meta.reason`.

## 5. Ограничения (названные, не умолчанные)

1. **Мутационные проверки — не мои.** Карточка запрещает мутации в этом слоте; девять строк §12 остаются за Lead'ом. Невакуумность обеспечена точными значениями и положительными контролями в каждом тесте, а не «> 0».
2. **`escalate` не бросает вообще.** Следствие: счётчик `failures` (§10.4) не может вырасти из исходов эскалатора — он остаётся за неожиданным броском в теле тика W-LIFE. Если владелец хочет видеть «неожиданный бросок» отдельным исходом, это правка замороженного union, а не поведения.
3. **Порог — не таймер.** Детектор не планирует себя: он вызывается safety-тиком планировщика (R-62, §14 п.1 — вне объёма шага). Своей живости у детектора нет.
4. **Сигнал тишины — журнальные вехи, не heartbeat** (§14 п.3): попытка, которая долго работает и не пишет вех, будет эскалирована — осознанный fail-closed выбор канона, не дефект реализации.
5. **`liveStallAttempts` доверяет `settledAt`/`state` из строки.** Строку собирает `store.ts`; маппер повторяет фильтр `settled_at IS NULL` только потому, что принимает и строки, собранные вызывающим. Гонка «строка прочитана до сеттлмента» отсекается по терминальному состоянию, но попытка, осевшая **после** чтения строк, будет эскалирована по устаревшим данным — это то же окно, что у любого чтения без транзакции, и его закрывает CAS перехода, а не детектор.
6. **Живой профиль, доска, `smoke`, полный набор** не запускались: гейты Lead'а. Тесты изолированы (фейки графа/часов/портов, ни одного файла, ни одной БД).
7. **Стык с рипером проверен структурно, а не в композиции**: тест (б) подаёт запрос формы `RecoveryAttention` (`taskId`+`reason`+`detail`, без `attemptId`); реальная врезка `escalate(outcome.attention)` — слот W-LIFE (`app.ts`).

## 6. Статус

**READY_FOR_REVIEW (R2).** Работа не принята (приёмка — за владельцем), коммитов нет, чужие файлы не тронуты, живой профиль и доска не затронуты, модельных вызовов, субагентов и полного набора тестов не было. R1 прошла независимое ревью (`PASS WITH FINDINGS`, 1 MINOR в моём файле) — правка по ней в §7; R2 ожидает дельта-верификатора.

## 7. Правка по ревью (F1)

**Находка F1 (MINOR):** комментарий `stall.ts:48-55` объявлял дедупом сам переход («у `needs-attention` нет self-edge в `TASK_TRANSITIONS`»). Это неверно для продакшн-порта: `BeadsTaskGraphAdapter.transition` (`beads-adapter/src/adapter.ts:584-619`) таблицу переходов не читает — гварды ревизия и `--if-status`/`--if-assignee`, повторный переход в тот же статус **допускается**. Дедуп — предварительное чтение вызывающего (`already`) плюс ревизионный CAS; в дизайне это уже исправлено (§4.2, §14.8). Я проверил фальсификацию по исходнику адаптера сам, прежде чем править.

**Что изменено (только текст; ни одной строки логики, ни одной сигнатуры, ни одного замороженного имени):**

| Файл | Где | Что |
|---|---|---|
| `stall.ts` | шапка модуля (`:16-21`) | «дедуп — свежее чтение эскалатора, а не таблица рёбер графа, которую продакшн-адаптер не читает» |
| `stall.ts` | док `STALL_STATE` (`:51-62`) | переход не несёт дедупа: адаптер пишет тот же статус дважды; держат чтение вызывающего (`already`) и ревизионный CAS (§4.2, §14.8) |
| `stall.ts` | док `createStallEscalator` (`:319-345`, новый абзац `:329-333`) | добавлен абзац «чтение обязано нести этот вес, потому что граф не может»; прежняя формулировка «`already` — это вся дедупликация» сохранена и уточнена |
| `tests/stall-detection.test.mjs` | шапка, п.3 (`:15-18`) | «дедуп — собственное чтение эскалатора»; таблица рёбер работу не делает |
| `tests/stall-detection.test.mjs` | док `graphDouble` (`:96-107`) | двойник **строже** продакшн-порта; проверка каталога принадлежит двойнику, а не порту под тестом |
| `tests/stall-detection.test.mjs` | подпись контроля в (ж) (`:535`, `:542-558`) | контроль называет проверяемое: свойство **двойника** (он читает каталог и отказывает), а дедуп держит вызывающий; сообщения `assert` уточнены |

Условия `assert` не менялись — только текст сообщений и комментарии: `commands.length === 1`, `moves`, `state`, `revision`, `refused/STALE_REVISION`, `unavailable` — те же.

**SHA256 (16 hex) до → после:**

| Артефакт | R1 (до F1) | R2 (после F1) |
|---|---|---|
| `packages/execution/src/stall.ts` | `F1DDDF00718CA8DE` | `F062D5924925B3E8` |
| `tests/stall-detection.test.mjs` | `06CC41266DE2FBAD` | `FB820F14E148C2E2` |
| `packages/execution/lib/index.js` | `5A53C68A3CFF3FFA` | `8DDFDD89A16DA607` |

Хеш бандла — снимок моей сборки R2 (перепроверен после правки отчёта: совпадает); три писателя собирают один пакет, поэтому последующая пересборка соседом его изменит — это ожидаемо и к моей ревизии не относится.

Хеш бандла изменился, потому что `lib/index.js` несёт док-комментарии (это же фиксирует `tests/boundaries.test.mjs:557-559`) — правка комментариев видна в артефакте, и это ожидаемо, а не признак изменения логики. Проверено механически по бандлу: новые фразы присутствуют (`that read is the whole deduplication` → `true`, `the graph's edge table` → `true`, `It carries no deduplication of its own` → `true`), старый неверный кадр отсутствует (`The transition is the deduplication` → `false`, `self-edge` → `false`). Поведенческая эквивалентность подтверждена повторным прогоном тех же семи сценариев и регрессии и неизменностью API/арностей (§3, R2-строки); посимвольного «до/после» бандла нет — старая сборка удалена `clean: true` при пересборке, поэтому в отчёте зафиксированы только хеши.

**Числа прогонов R2:** typecheck `0`; сборка под build-lock `0` (`Build complete in 35103ms`); `tests/stall-detection.test.mjs` → `tests 7 / pass 7 / fail 0`, exit `0`; `tests/board.test.mjs` → `tests 24 / pass 24 / fail 0`, exit `0`; API-проба → арности `1/1/1/1` и `escalate=1`.
