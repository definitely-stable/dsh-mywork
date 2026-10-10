# Независимое ревью шага 9 и дельта-проверка правок

- **Предмет:** шаг 9 «Продолжение после reject: этап 4 закрывается». База 8c70698, незакоммиченное дерево.
- **Роль:** независимый ревьюер (read-only), затем отдельный дельта-верификатор правок после ревью.
- **Артефакты-источники:** `.tmp/runtime-composition/step9-review.md` (проход 1, вердикт `PASS WITH FINDINGS`) и `.tmp/runtime-composition/step9-delta.md` (дельта-проход, вердикт `FIXES PARTIALLY VERIFIED`).
- **Что дальше:** находки обоих проходов закрыты правками Lead'а (FREEZE-reject §8, «Дельта 8» и «Дельта 9»); незакрытые ограничения названы в отчёте исполнения.

---

## Проход 1 — независимое ревью (`PASS WITH FINDINGS`)

# Шаг 9 (`R-81` + `R-82`/`R-79`/`R-80`/`R-83`/`R-72`/`R-06`) — независимое ревью

- **Предмет:** незакоммиченное рабочее дерево на базе `8c70698` (`git log --oneline -1` → `8c70698 chore(campaign): checkpoint the step-8 stage-4 gate slice`).
- **Роль:** independent reviewer шага 9, read-only; писал только в `.tmp/` (`.gitignore:5` → `/.tmp/`).
- **Снимок дерева:** 2026-10-10 20:39–20:58 (+05:00). За время прохода дерево менялось **автором** (28 записей `git status --porcelain` в 20:40 → 31 в 20:56: появились `M .work/plan-v0.3/01-MASTER-PLAN.md`, `M .work/plan-v0.3/README.md`, `?? .work/plan-v0.3/evidence/runtime-composition-reject-slice.md`). Все цитаты по `packages/**` и `tests/**` сняты после последнего изменения этих файлов; цитаты по `.work/**` — на ревизии 20:56.
- **Сборка:** `packages/*/lib/` собраны 20:40–20:41, то есть **после** последних правок `src/**` (20:18 у `review-queue.ts`). Новые символы в бандлах есть (`attempt-not-adoptable`, `worktree-binding-vanished`, `headShaRead`, `createRejectContinuation`). Гонки `ERR_MODULE_NOT_FOUND` за весь проход **не встретилось ни разу**.

---

## 1. Вердикт

**PASS WITH FINDINGS.**

Центральное утверждение шага («продолжение после reject исполняется») подтверждено сквозным прогоном на реальной композиции: reject-плечо доходит до `done` вторым циклом, ровно две строки `attempt`, второй прогон в каталоге заверну́той попытки, перенаправление вместо §9-claim, новый review — всё это измерено, а не заявлено (6/6, `fail 0`, exit 0). Новые сюиты не вакуумны: у каждой ключевой проверки есть различающая сила. Но рядом стоят две MAJOR-щели (непубликованные счётчики `R-80` при невыполненном пункте монтажа §4; живой дефект бюджета идентификатора операции `R-84`, который шаг измерил и **не** исправил) и пачка prose/process-дефектов, включая утверждение «сага §9 не вызывается вовсе», опровергнутое собственной дельтой 5.

---

## 2. Проверенные команды

| Команда | exit code | Наблюдение |
|---|---|---|
| `git log --oneline -1` | 0 | `8c70698 chore(campaign): checkpoint the step-8 stage-4 gate slice` — коммитов шага нет |
| `git status --porcelain` | 0 | 20:40 — 28 записей; 20:56 — 31; только ожидаемые файлы + правки автора в `.work/**` |
| `git status --porcelain packages/core packages/contracts` | 0 | `M packages/contracts/src/claim.ts` (разрешённое дельтой 3/4 расширение); `packages/core/**` — **пусто** |
| `git status --porcelain packages/controller/src/scheduler-arming.ts packages/execution/src/instance-binding.ts packages/execution/src/attempt-run.ts packages/execution/src/attempt-context.ts packages/controller/src/integration.ts packages/controller/src/review-launch.ts packages/gate-runner` | 0 | **пусто** — замороженные поверхности шагов 3–8 не тронуты |
| `node --test tests/stage4-gate.test.mjs` | **0** | `tests 6 / pass 6 / fail 0`; reject-плечо печатает `state=done successor=A-355d910f-… worktrees=2 handoff=["raw-evidence","execution-state"]` |
| `node --test tests/review-reject-continuation.test.mjs` | 0 | `pass 11 / fail 0` |
| `node --test tests/reject-continuation.test.mjs` | 0 | `pass 18 / fail 0` |
| `node --test tests/claim-adoption.test.mjs` | 0 | `pass 5 / fail 0` |
| `node --test tests/attempt-head-window.test.mjs` | 0 | `pass 7 / fail 0` |
| `node --test tests/runner-canon.test.mjs` | 0 | `pass 4 / fail 0` |
| `node --test tests/admission-routing.test.mjs` | 0 | `pass 30 / fail 0` |
| `node --test tests/gates-runner.test.mjs` | 0 | `pass 10 / fail 0` (в т.ч. `a gate that exceeds its bound is a timeout, and the process is killed`) |
| `node --test tests/worker-production.test.mjs` | 0 | `pass 7 / fail 0` |
| `node --test tests/gates-admission.test.mjs` | 0 | `pass 7 / fail 0` |
| `node --test tests/attempt-head-pin.test.mjs` | 0 | `pass 7 / fail 0` — негативный контроль F20 `:739-759` зелёный |
| `node --test tests/review-production.test.mjs` | 0 | `pass 17 / fail 0` |
| `node --test tests/review-reject.test.mjs` | 0 | `pass 8 / fail 0` |
| `node --test tests/review-evidence-witness.test.mjs` | 0 | `pass 6 / fail 0` |
| `node --test tests/review-evidence.test.mjs` | 0 | `pass 6 / fail 0` |
| `node --test tests/boundaries.test.mjs` | 0 | `pass 32 / fail 0` — расширение контрактов границами принято |
| `node --test tests/recovery-composition.test.mjs` | 0 | `pass 7 / fail 0` |
| `node --test tests/scheduler-events.test.mjs` | 0 | `pass 10 / fail 0` |
| `node .tmp/runtime-composition/probe-opid.mjs` (мой probe, ниже) | 0 | `scheduler-claim:T-1:r1:Neo-1` = 28 → artifactId = 65 → `putArtifact` **THREW** `EvidenceError invalid-input`; `saga.recover` (ветка complete) **THREW** то же |
| `git check-ignore -v .tmp/runtime-composition/step9-review.md` | 0 | `.gitignore:5:/.tmp/` — мой scratch игнорируется |
| `Get-ChildItem -Recurse -File -Include *.orig,*.bak,*.sqlite,*.rej -Path packages,tests` | 0 | пусто — писаемых артефактов от черновой работы в репозитории не осталось |
| `Select-String -Path packages/controller/src/app.ts -Pattern 'headsHealed'` | cmdlet, внешнего кода нет | 0 совпадений — счётчики `R-80` на поверхности приложения не публикуются нигде (см. F1) |
| grep-инструмент, `pattern="action: 'complete'"`, `include=*.mjs`, `path=tests` | — (инструмент, не процесс) | **No matches found** — путь `-recovered-complete-` не покрыт ни одним тестом (см. F2) |

Полный `corepack pnpm run check` **не запускался** (запрет брифа: параллельная сборка автора стирает `packages/*/lib/`). Ни одного `ERR_MODULE_NOT_FOUND` при этом не наблюдалось.

---

## 3. Findings

### F1 — MAJOR. Счётчики `R-80` считаются и выбрасываются: пункт монтажа FREEZE §4 не выполнен

- `packages/controller/src/app.ts:2113-2117`: `const recovery = await recoverUnfinishedWork(); return Object.freeze({ operations: recovery.operations, leases: leadership.staleLeasesReclaimed + recovery.leases })` — `headsHealed`/`headsUnwitnessed` **не покидают** хук активации. `grep 'headsHealed' packages/controller/src/app.ts` → пусто.
- Поверхность приложения (`packages/controller/src/app.ts:804-826`: `admissionRouting`, `attempts`, `reviewPath`, …) не публикует ни записей, ни счётчиков `RejectContinuation`: `rejectContinuation` встречается только в `:1026` (объявление), `:1544-1547` (сток) и `:2039-2048` (композиция).
- FREEZE-reject §4 «Монтаж» требует буквально: «поверхность приложения получает аддитивные `rejectContinuation` (записи/счётчики) и `recovery.headsHealed`». Ни того, ни другого нет; **дельты в §8 этого не фиксируют** (в отчёте автора это названо ограничением 6, `.work/plan-v0.3/evidence/runtime-composition-reject-slice.md:71`).
- Почему это важно: критерий 7 дизайна требует, чтобы проход «не молчал». Проход действительно считает и пишет `entries` (`packages/execution/src/reconcile.ts:531-563`), но `entries` по собственному докблоку модуля остаются в слое, а до развёртывания не доходит **ни одно** число: `ReconcileReport` (`packages/lease/src/lifecycle.ts:56-61`) закрыт парой `operations`/`leases`. То же с продолжением: счётчики `continued`/`skipped`/`failed` и кольцо записей — единственная наблюдаемость перенаправления, и она недостижима для эксплуатации. Владелец не может отличить «наследник продолжен» от «тик ничего не сделал».
- Минимальная правка: геттер на поверхности приложения (`rejectContinuation: () => rejectContinuation?.entries()/stats()`) и пара счётчиков последнего прохода рядом с `attempts`; файл `app.ts` — слот Lead'а, контрактов это не требует.

### F2 — MAJOR. Бюджет идентификатора операции по-прежнему нарушен на **ординарном** пути (`R-84`): шаг исправил только свой ключ

- Арифметика из исходника: `packages/execution/src/service.ts:452` — `const artifactId = \`${input.auditId}-artifact\``; `:1564` — `auditId: \`${intent.operationId}-recovered-complete-${randomUUID().slice(0, 8)}\``; суффикс `-recovered-complete-XXXXXXXX` = 20 + 8 = 28, плюс `-artifact` = 9 ⇒ `len(operationId) + 37 ≤ 64`; предел даёт `packages/evidence/src/metadata.ts:40` (`MAX_ID_LENGTH = 64`) и `:112` (`readId` бросает `EvidenceError('invalid-input')`), а `putArtifact` зовёт это первым делом (`packages/evidence/src/artifacts.ts:133-134`). Итого **operationId ≤ 27** — ровно то, что записала `w-reject`.
- Ординарный ключ: `packages/controller/src/admission-routing.ts:269` — `scheduler-claim:${taskId}:r${revision}:${agentId}`. На фикстурах самого репозитория (`tests/stage4-gate.test.mjs:157-158`: `TASK_ID='T-1'`, `AGENT_ID='Neo-1'`, `OPERATION_ID = scheduler-claim:T-1:r1:Neo-1` — `:158`) это **28** символов ⇒ artifactId **65**.
- Воспроизведение (мой probe `.tmp/runtime-composition/probe-opid.mjs`, exit 0): `putArtifact` с ровно этим artifactId → `THREW EvidenceError code=invalid-input :: dsh-mywork: artifact request.artifactId is not a usable identifier`; затем тот же отказ, но уже из **реальной саги**: состояние «намерение `projected` + его живая попытка + задача `assigned` на claimant'е» (окно, которое код сам называет достижимым, `service.ts:1487-1494`) → `saga.recover({action:'recover', …})` → `THREW EvidenceError invalid-input`.
- Последствие: `packages/execution/src/reconcile.ts:597-602` зовёт `saga.recover` для **каждого** открытого намерения **без** `try/catch`; бросок распространяется, и активация падает fail-closed (докблок `reconcile.ts:124`). Транзакция откатывается, намерение остаётся открытым ⇒ следующая активация падает снова. Это не «редкая ветка», а ядовитая пилюля ровно в том окне, ради которого существует §49.
- Дефект **не введён** шагом (ординарный ключ существовал и раньше) и **записан**: `01-MASTER-PLAN.md:601` — строка **R-84** с владельцем `Lead` и триггером. Поэтому это не BLOCKER приёмки шага: §7 дизайна прямо предписывает «новые дефекты записываются в §16 без правки в том же шаге». Но вопрос брифа «оставил ли шаг живой дефект неисправленным» имеет ответ **да**, и он остаётся таковым: гварда длины у `schedulerClaimOperationId` нет, а теста, который бы краснел на ключе длиннее 27, не существует (см. §5).
- Минимальная правка (вне объёма шага, следующим): длина ключа нормируется там, где он минтится (или общий `operationIdFor`, ограничивающий ключ), плюс тест на **самом коротком** продовольственном ключе. Триггер в §16 стоит уточнить: «длинный `taskId`» вводит в заблуждение — переполняется уже на `T-1`/`Neo-1`.

### F3 — MINOR. Отказ `NO_WORKTREE` возвращается **раньше** guard'а по `kind`: докблок модуля обещает не то, что делает код

- `packages/controller/src/reject-continuation.ts:344-357` (`if (!registered) return record({outcome:'refused', code:'NO_WORKTREE', …})`) стоит **до** `:363` (`if (admission.kind !== 'worker') return undefined`).
- Докблок модуля (`:31-35`) утверждает: «A decision of kind `review` falls through untouched **even when the task holds a successor**». В ветке `!registered` это неверно: решение `kind:'review'` получит запись `refused`, а сток (`packages/controller/src/app.ts:1545-1546`) на неё `return` — review-решение будет проглочено, критерий 7 шага 4 не выполнится.
- Достижимость: **не подтверждена**. Review-решение требует review-состояния задачи, а живой наследник существует только в `ready`/`assigned`/`executing`; `rejectReview` в ветке `absent` оставляет задачу в `changes-requested` (`review-queue.ts:2356`), а `exhausted`-ветка наследника не создаёт вовсе. Я не смог построить состояние, где обе половины истинны, поэтому это **латентный** дефект порядка guard'ов, а не живой. Тест `tests/reject-continuation.test.mjs:535-548` (случай «г») подаёт worker-решение и потому этот порядок не покрывает.
- Минимальная правка: поднять guard по `kind` выше ветки `!registered` (или переписать докблок).

### F4 — MINOR. «Сага §9 не вызывается вовсе» — ложь, и она стоит в коде шага

- `packages/controller/src/app.ts:1535-1538`: «The redirect sits after the precheck and before the routing, **so the §9 saga is never invoked for that task**». То же в критерии 4 дизайна (`.work/plan-v0.3/evidence/runtime-composition-reject.md:153`).
- Опровергнуто собственной дельтой шага (FREEZE §8, дельта 5): воркер в `runAttempt` сам зовёт `saga.claim` (`packages/execution/src/worker.ts:1159` прокидывает `attemptId`), и именно шаг 4 саги проецирует `ready → assigned` и пишет binding (`packages/execution/src/service.ts:1007`, `:1049`). Дельта 5 говорит это дословно («воркер в `runAttempt` зовёт `saga.claim` сам (K2), и шаг 4 саги проецирует `ready → assigned` + `bindAttempt`»). Сквозной прогон это подтверждает: журнал второго цикла содержит `ready->assigned` (`tests/stage4-gate.test.mjs:1442-1446`) — ход сделан сагой, потому что `reject-continuation` графа не касается вообще.
- Что **верно** и где это проверено: не вызывается **§9-claim маршрутизатора** — `reject-continuation.test.mjs:480` (`sink.claims.length === 0`) и `:688`. Критерий 4 в части «`routingAdmit` не вызывается» выполнен; в части «сага не вызывается вовсе» — нет, и это противоречие между критерием/комментарием и измерением.
- Почему это важно: это ровно тот класс дефекта, который шаг чинит в D6/R-72 и X2 — предложение, которое перестало быть правдой. Оно осталось в `app.ts`, то есть в файле, который шаг считает своим.
- Минимальная правка: «the routing's §9 claim is never invoked for that task; the worker's own claim adopts the registered attempt under the attempt's own operation key».

### F5 — MINOR. Записанное измерение длины отвергнутого ключа (52) расходится с кодом и с арифметикой (50)

- `.work/plan-v0.3/evidence/runtime-composition-reject-slice.md:53` и `01-MASTER-PLAN.md:601` (R-84): «`review-reject:<uuid>` = 52 символа».
- Измерено: 14 (`review-reject:`) + 36 (UUID с дефисами) = **50**; то же число стоит в `packages/execution/src/review-queue.ts:2299` («— 50 characters —») и в `tests/review-reject-continuation.test.mjs:392`. Вывод (50 > 27) не меняется, но расходятся **числа автора и код**.
- Минимальная правка: поправить два места в `.work/**`.

### F6 — MINOR. Файл вне замороженной карты владения правил слот, которого в карте нет

- FREEZE-reject §1.3: «Файл вне списка слота §4 не трогается»; §4 не содержит ни одного слота для `tests/review-production.test.mjs`, а файл изменён (`git diff --stat`: +42/−…, добавлена миграция `attempt-worktree` в `openDatabase`, `:250-262`, и правки утверждений `:673-720`).
- Отчёт автора называет причину — лишний слот `W-PRODPIN` (`runtime-composition-reject-slice.md:63`: «миграция привязки в `review-production`»), — то есть это не скрыто, но и **не зафиксировано**: в §8 дельт нет, в §4 слот не добавлен.
- `tests/worker-production.test.mjs` имеет ту же формальную проблему, но она **покрыта** дельтой 6, которая называет четыре сдвинутых пина; `tests/recovery-scenarios.test.mjs` покрыт дельтой 4 («его follow-up — одна строка»).
- Минимальная правка: дельта (или строка в §4), называющая файл и владельца, — иначе следующий ревьюер вынужден выводить это из отчёта исполнения.

### F7 — MINOR. Сдвиг пинов `worker-production` — не ослабление, но и не «усиление» того свойства, ради которого они стоят

- `tests/worker-production.test.mjs:587-601`, `:602-613`, `:620-623`. Подтверждаю усиление **механизма**: новая форма утверждает `prepares.length === 1` и `fakes.count('worktrees.resolve') === 0`, тогда как старая ждала **второй** `prepare` и `resolve` (`:594-596` до правки). `tests/lib/attempt-fakes.mjs:178-196` показывает, что второй `prepare` получает `WORKTREE_ALREADY_REGISTERED`, а `resolve` отвечает из in-memory карты, — то есть новая форма действительно строже.
- Но пин «сессия идёт в каталоге попытки» (`:634-636`: `request.worktree.path === registration.path`) **не различает** принятие дубля и чтение реестра: `registration` — это результат того же `prepare` (`attempt-fakes.mjs:196`), из которого сага записала durable-строку, поэтому равенство выполняется при обеих реализациях. Предсказание K3 («пин исчезнет вместе с `registrations`») **не сбылось** — пин остался, — но различающая сила переехала в `:587-601` и в сквозной прогон, а сам пин стал тавтологичным для M4.
- Минимальная правка: сравнивать путь прогона с durable-строкой (`rawRows(app, 'SELECT path FROM attempt_worktree WHERE attempt_id = ?')` — тот же файл уже умеет это на `:668`), а не с реестром фикстуры.

### F8 — NIT. Якорь `task.ready`, закреплённый новым тестом, указывает на комментарий в 15 строках от писателя

- `tests/scheduler-events.test.mjs:281-285` требует, чтобы причина содержала `/review-queue\.ts:2352/`; сама причина — `packages/controller/src/scheduler-events.ts:100`. Писатель хода — `packages/execution/src/review-queue.ts:2367` (`const reopened = await moveTask(claim.taskId, 'ready', meta)`); строка `2352` — это комментарий ветки `absent` (`:2351-2356`).
- Соседние якоря этого же инвентаря, которые шаг сдвинул, **верны**: `packages/controller/src/attempt-launch.ts:103` = `completed: 'agent.idle'`, `:104` = `failed: 'agent.failed'`.
- Минимальная правка: `:2367` (или начало блока `:2358`).

### F9 — NIT. 12 hex-символов ключа тратят на один символ меньше, чем позволяет бюджет

- `packages/execution/src/review-queue.ts:2304`: 14 + 12 = 26 ≤ 27, то есть 13 символов влезают ровно (artifactId = 64). Усечение UUID до 48 бит — детерминированное, и коллизия двух review дала бы отказ `insertIntent` («already recorded») на втором reject'е. Вероятность ничтожна, но запас свободен.
- Минимальная правка: `.slice(0, 13)`, либо комментарий, называющий причину выбора 12.

---

## 4. Что проверено и сочтено корректным

**Центральное утверждение — измерено, а не принято на слово.** `node --test tests/stage4-gate.test.mjs` → 6/6, exit 0; reject-плечо проходит до `done`. Каждая часть заявления имеет якорь:

1. **Возврат в `ready` и перенаправление.** `tests/stage4-gate.test.mjs:1358-1371`: журнал `…reviewing->changes-requested`, `changes-requested->ready`, состояние `ready`, и рядом — что домен это ребро разрешает. Перенаправление: `packages/controller/src/app.ts:1544-1547` между `precheck` (`:1532`) и `routingAdmit.admit` (`:1548`); «маршрутизатор не спрошен» закреплено `tests/reject-continuation.test.mjs:480`, `:688`.
2. **Ровно одна новая попытка.** `tests/stage4-gate.test.mjs:1447-1450`: две строки `attempt` и та же личность наследника; `:1375-1390` — что у наследника свой `fence` (строго больше), свой epoch, `agent_id` заверну́той попытки и ключ `review-reject:<12 hex>`. Это **свойство**, а не фикстура: число читается из БД. Утверждение критерия 4 про «`claim.commands.length` не растёт» живёт не здесь, а в юнит-сюите (`reject-continuation.test.mjs:480`), и это названо в докблоке самого теста (`stage4-gate.test.mjs:1436-1438`: «the proof is a row count rather than the journal») — честно.
3. **Тот же каталог.** `tests/stage4-gate.test.mjs:1451-1455` сравнивает `pieces.run.calls[1].cwd` с `pieces.run.calls[0].cwd`, где `cwd` — это `request.worktree.path` из фейка (`:731`), то есть значение, которое произведено кодом, а не согласовано фикстурой: при возврате к `prepare` каталог выводился бы из `attemptId` и равенство покраснело бы. Отдельно — `tests/attempt-head-window.test.mjs:869-922`: путь прогона равен **другому** каталогу, заранее записанному в durable-строку, а реестр фикстуры для этой попытки **удалён** (`:895`), и после прогона регистрации по-прежнему нет (`:914-918`) — это прямое различающее доказательство для R-81г.
4. **Сеттлмент и новый review.** `tests/stage4-gate.test.mjs:1450` (наследник `completed`), `:1456-1458` (второй review в состоянии `queued`), `:1461-1483` (approve + integrate → `done`). Settleability принятой попытки доказана отдельно, как before/after: `tests/claim-adoption.test.mjs:359-393` — сначала `saga.settle` отказывает `CONTRACT_MISMATCH: … names no claim saga` (K1), после принявшего claim та же пара аргументов отвечает `ok`, а строк по-прежнему одна (`:379`).
5. **Принятие durable-привязки воркером.** `packages/execution/src/worker.ts:731-819` (`adoptDurableBinding` + `prepareWorktree`), типизированный конфликт — `:790-804`, тест — `tests/attempt-head-window.test.mjs:924-960` (включая `details.reason === 'worktree-base-mismatch'` и «попытка засеттлена как failed, а не оставлена живой», `:953`).
6. **Копия строки и FK-порядок.** `packages/execution/src/review-queue.ts:2307` (`insertAttempt`) → `:2317-2326` (копия `path`/`branch`/`baseSha`); `packages/execution/src/worktree-schema.ts:47` — `PRIMARY KEY REFERENCES attempt(attempt_id)`, `packages/storage/src/sql.ts:169` — `PRAGMA foreign_keys = ON`. Порядок действительно несущий, и это ровно то, что требует дельта 3(3). Пин — `tests/review-reject-continuation.test.mjs:379-410` (включая `head_sha NULL`, `settled_at NULL`).
7. **Guard'ы хода `changes-requested → ready`.** `review-queue.ts:2350` (`exhausted` → возврат, эскалация человека сохранена), `:2356` (`worktreeBinding === 'absent'` → возврат), `:2367` (сам ход), `:2374-2379` (типизированный отказ `ADAPTER_UNAVAILABLE` + `details.reason: 'continuation-not-moved'` — честное имя для состояния, которое нечем перечислить). Пин на порядок — `tests/review-reject-continuation.test.mjs:422-446`: зонд читает durable-строку **в момент** хода, то есть доказывает, что ход не мог обогнать коммит. Пин на лимит — `:447-468`.
8. **`R-82`.** `resolveReviewLoopLimit` читает `budget.maxReviewLoops` (`review-queue.ts:1063-1072`), `DEFAULT_MAX_REVIEW_LOOPS = 3` назван резервом в докблоке (`:118-129`). Тесты: `tests/review-reject-continuation.test.mjs:320-375` (в т.ч. негативный контроль на `maxAttempts`), `tests/review-reject.test.mjs:468-556` — третий прогон с `maxAttempts: 1` даёт `loopLimit 3` и `dbAttempts 3`, то есть M2 действительно краснеет.
9. **`R-79`.** `readArtifactRef` получает открытую транзакцию и проверяет ссылку через `getArtifact` (`review-queue.ts:797-830`), словарь отказа — `CONTRACT_MISMATCH` + `artifact-not-stored` / `artifact-hash-mismatch`. Анти-вакуумный контроль есть: `tests/review-reject-continuation.test.mjs:504-509` — та же самая ссылка, честно положенная, допускается; `:531-551` — проверены все пять полей; `:553-...` — на retry-пути подлинность решается раньше фингерпринта.
10. **`R-80`.** Свидетель — своё поле тела отчёта (`worker.ts:420-447`, `:617`), население — `listUnsettledHeads` (`worktree-store.ts:209-247`), шаг прохода с гейтом по свидетелю и двумя счётчиками — `reconcile.ts:472-563`. Негативный контроль **перенесён на проход** (то, чего требовал A7(d) фальсификатора): `tests/attempt-head-window.test.mjs:712-762` — без свидетеля `headsHealed 0`/`headsUnwitnessed 1` и запись в `entries`; `:798-834` — бросивший и «непонятный» читатель считаются, но не пишут; `:764-797` — живая попытка вне населения; `:835-867` — проход без стора не наблюдает ничего. Композиционный читатель (`app.ts:1432-1457`) не может подменить свидетель артефактом саги: `service.ts:453-468` пишет аудит-артефакты **без** `attemptId`, поэтому `attempt_id = ? AND kind = 'worker-report'` (`app.ts:1438`) отвечает только тело отчёта (`worker.ts:112-113`, `:622-629`) — проверено чтением исходника.
11. **Расширение контрактов осталось в объявленных границах.** `packages/contracts/src/claim.ts:220-232` — **одно** необязательное поле и докблок (+13 строк, весь дифф файла); закрытых списков `*_FIELDS` в файле нет. Второе поле — `WorkerAdmission.attemptId` — живёт в `packages/execution/src/worker.ts:189-199` и разрешено дельтой 4; прокидка — `:1156`. Путь принятия **один**: `adoptableAttempt` (`service.ts:602-620`) вызывается предполётом (`:1108-1121`, чтобы частый отказ не оставлял durable-мусора) и внутри `createAttempt` (`:667-676`); отказ — `CONTRACT_MISMATCH` + `attempt-not-adoptable`, не молчаливый минт, и это покрыто `tests/claim-adoption.test.mjs:404-462` (три случая: нет / терминальна / чужая). Запись названной попытки на намерение идёт через **существующее** поле патча `advanceIntent` (`packages/execution/src/store.ts:225`, `:236`, `:245`) — это не третье расширение. Варианта (C) слота (принятие по совпадению `operationId`) в коде нет: `grep` по `operationId` в `service.ts` не даёт второго триггера.
12. **`R-83`.** `tests/gates-runner.test.mjs:180-187` — не вакуумно: оно падает, если `error.killed` не `true` (тогда и вердикт был бы не `timeout`). Но это **одно и то же** платформенное поле, сказанное дважды: `packages/gate-runner/src/runner.ts:511` читает `killed` с ошибки `execFile`, `:519-520` выводит из него вердикт, а `renderGateLog` (`:297-301`) печатает и `verdict`, и `killed` из одного `ExecOutcome`. Это заявление о **платформе** (Node убил прямого ребёнка), а не самоотчёт MyWork, — но и **не** утверждение о живости: единственная проверка отсутствия осиротевшего процесса удалена, а на Windows убийство `.cmd`-шима прямого ребёнка потомков не гарантирует. Дельта 1 называет это сама; я это подтверждаю и не считаю дефектом, а принятым ограничением.
13. **`R-72`/`R-06`.** `git diff -- tests/admission-routing.test.mjs` — изменён **ровно один** литерал (`:331`); поведение (`unrouted`/`CLAIM_UNROUTED_KIND`/порядок) не сдвинуто, а сам маршрутизатор закрывает гейт первым (`admission-routing.ts:487-491`), поэтому закрытый гейт по-прежнему только `deferred`. `tests/runner-canon.test.mjs` него вакуумен: четыре явных стража пустоты (`:125`, `:131-134`, `:165-173`), сопоставление шагов `check` с **разобранными значениями** `scripts` (`:189-193`) и `deepEqual(steps, CHECK_STEPS)` (`:194`) — M8 обязан покраснеть. Состав и порядок `check` совпадают с FREEZE §2.5 дословно (`package.json:17`).
14. **Закрытый гейт не оставляет застрявшую задачу.** `app.ts:1544` гейтит редирект тем же источником, что маршрутизатор (`app.ts:1151`), а `admission-routing.ts:487-491` при закрытом гейте не заявляет ничего; `resume` перечитывает гейт сам (`attempt-launch.ts:766-790`, `deferred`/`ADMISSION_CLOSED`). Пин — `tests/reject-continuation.test.mjs:674-688` (задача не двинута, записей нет, маршрутизатор отложил). **Что остаётся вне guard'а:** редирект стоит **после** `precheck` (`app.ts:1532-1534`), поэтому отказ предполёта (необъявленная identity решения / нечитаемая задача, `attempt-launch.ts:574-592`) пропускает продолжение в этом тике. Задача при этом остаётся в `ready` с живым наследником, следующий тик повторит попытку, и `resume` резолвит identity по `attempt.agentId`, а не по решению, — то есть это отложенность, а не застревание; поведение осознанно и запинено (`tests/reject-continuation.test.mjs:690-702`). Остаточный риск: решение, называющее identity, которой нет среди объявленных, будет вечно отказывать на `precheck`, и продолжение не запустится никогда — но тогда и ординарный claim этой задачи не состоялся бы (K2 фальсификатора остаётся в силе как «тик ничего не делает», а не как «вторая попытка»).
15. **Повтор не запускает второго.** `reject-continuation.ts:289`, `:365-376`, `:437` — память берётся **после** запуска, поэтому отказ остаётся повтором-ретраем: `tests/reject-continuation.test.mjs:617-635` и `:636-653` (пара «skip после запуска» / «retry после отказа») — именно это различение.
16. **Тест-сайд, о котором спрашивали.** `tests/recovery-scenarios.test.mjs:761-768` — набор по-прежнему **закрыт** (`deepEqual` по отсортированным ключам из шести), свойство «в отчёт восстановления нет канала из memory» держится: седьмое поле по-прежнему краснеет. `tests/worker-production.test.mjs` — см. F7. `tests/gates-runner.test.mjs` — см. п. 12.
17. **Процесс.** HEAD = база (`8c70698`), коммитов нет; `packages/core/**` не тронут; замороженные поверхности шагов 3–8 (`scheduler-arming.ts`, `instance-binding.ts`, `attempt-run.ts`, `attempt-context.ts`, `integration.ts`, `review-launch.ts`, `gate-runner/**`) — `git status` пуст; `.tmp/` игнорируется; `*.orig/*.bak/*.sqlite` в `packages/`, `tests/` нет; `tests/stage4-gate.test.mjs:26-36` и `:73-86` описывают ровно то, что сюита доказывает (включая честное «the branch where the hop fails … this suite does not exercise it», `:80-83`).

---

## 5. Невоспроизводимые утверждения

1. **Мутационная матрица шага (M1–M10, M-A/M-B, M-C/D/E, M6/M7 и «мутация принятия»)** — не воспроизводилась: бриф запрещает править любые файлы вне `.tmp/`, а мутация требует правки `packages/**`. Мои read-only заменители перечислены в §4 и названы поштучно (для каждой мутации — утверждение, которое обязано покраснеть и почему оно различает). Отдельно: **M5** («убрать перенаправление») на уровне композиции может покраснеть только на числе строк `attempt` (`stage4-gate.test.mjs:1448`); я не запускал её и не выдаю за проверенную.
2. **`w-test` не мог мутировать kill-путь раннера** — подтверждено только владением файла (FREEZE §4: у W-TEST ровно `tests/gates-runner.test.mjs`), попытки мутации не было.
3. **«Сага §9 не вызывается вовсе»** — не воспроизвелось как истинное; воспроизвелось как ложное (F4), причём имено из измерения самого шага (журнал `ready->assigned` в `stage4-gate.test.mjs:1442-1446`). Это не отказ команды, а отклонённое утверждение.
4. **Полный гейт `corepack pnpm run check`** — сознательно не запускался (запрет брифа, конкурирующая сборка `lib/`). Поэтому пункты FREEZE §6 «`check` целиком exit 0» и «отпечаток среза до/после совпал» я **не** подтверждаю: это зона Lead'а. Индивидуальные прогоны (см. §2) прошли без гонки.
5. **Одна моя команда упала:** `Select-String -Pattern "action: 'complete'|action: \"complete\""` → exit 1 (ошибка позиционного параметра PowerShell, не дефект репозитория). Повтор через grep-инструмент по `action: 'complete'` → «No matches found», и это уже содержательный результат: путь `-recovered-complete-` в тестах не покрыт (основание для F2).
6. **`.work/**` — движущаяся цель:** `01-MASTER-PLAN.md` и `README.md` изменились во время прохода (20:56), `runtime-composition-reject-slice.md` появился в процессе. Мои ссылки на §16 (`R-84`…`R-87`) — на ревизию 20:56.

---

## 6. Что осталось непроверенным и почему

1. **Композиционный `R-80`-путь (стор + читатель в `app.ts`)** не покрыт ни одним тестом: `headsHealed > 0` через `createMyWorkApplication` не утверждается нигде (`grep` по тестам: только `tests/attempt-head-window.test.mjs`, который строит **свой** реконсилер, и `tests/recovery-scenarios.test.mjs:766`, который проверяет лишь наличие ключей). Более того, читатель в тесте и читатель в композиции — **разные функции**: тестовый (`attempt-head-window.test.mjs:589-603`) читает артефакт по точному id и имеет второй источник (gate results), композиционный (`app.ts:1433-1457`) берёт последний `worker-report` по `attempt_id` и gate results **сознательно** не признаёт. Докблок теста (`:570-571`: «The witness reader the composition mounts») в этой части неточен. Я проверил безопасность SQL только по исходнику (см. §4.10), не прогоном.
2. **`R-84` в живом развёртывании.** Мой probe — синтетический стор, фейковый граф, фикстурные id; триггер §16 («первый прогон восстановления на реальном `bd` с длинным `taskId`») не воспроизводился и не мог быть воспроизведён в read-only (живой профиль и леджер запрещены). Не проверено также, срабатывает ли `bd`-граф на реальных id иначе.
3. **Гонки.** Аргумент «окно между `ready` и вторым тиком закрыто конструкцией» (дизайн D2в шаг 2) и частичный уникальный индекс `attempt_task_live_lease` под одновременным тиком — не гонялись: два тика в одном процессе в моих прогонах не конкурировали.
4. **Осиротевшие процессы на Windows** после удаления `waitForExit` — не проверялись (процессного зонда я не писал; см. §4.12).
5. **Ветки, названные автором честными ограничениями** и не покрытые сквозным прогоном: `continuation-not-moved` (`review-queue.ts:2374`), `worktreeBinding: 'absent'` (`:2356`), отказ `afterSettle` после успешного запуска. Согласен с их статусом «названо, не проверено».
6. **`tests/review-production.test.mjs`**: я прочитал дифф (+42) и подтвердил, что добавлена недостающая миграция и что утверждения не ослаблены, но отдельного прогона «что сюита доказывала до и после» не делал — вопрос о законности правки файла вне карты владения (F6) остаётся процессным, а не содержательным.
7. **Девятнадцать записей §3.24, `W-DOC` (0.4), `R-85`/`R-86`/`R-87`** — вне приёмки шага; я проверил лишь то, что `R-86` действительно записан (`01-MASTER-PLAN.md:603`) и что новая проза `scheduler-events.ts:95-105` **правдива** (`grep 'task.ready'` по `packages/**` даёт только союз контрактов `contracts/src/scheduler.ts:123,142` и сам инвентарь) — то есть требование фальсификатора X2 «либо правь прозу, либо записывай дефект» выполнено двумя способами сразу.


---

## Дельта-проход — проверка правок (`FIXES PARTIALLY VERIFIED`)

# Шаг 9 — дельта-проверка правок после ревью (pass 1: `PASS WITH FINDINGS`)

- **Предмет:** только правки автора после ревью (FREEZE-reject §8, «Дельта 7» и «Дельта 8») и то, что они задели. Повторного ревью шага целиком нет.
- **Роль:** delta verifier, read-only; писал только в `.tmp/` (`.gitignore:5:/.tmp/`).
- **База:** `8c70698`, незакоммиченное дерево; `git status --porcelain` → **31** запись (тот же набор, что у pass 1 в 20:56).
- **Пакет правок (по mtime, доказательство «трогали только заявленное»):** `reject-continuation.ts` 21:03:47, `app.ts` 21:03:53, `scheduler-events.ts` 21:04:04, `tests/scheduler-events.test.mjs` 21:04:06, `01-MASTER-PLAN.md` 21:04:21, `runtime-composition-reject-slice.md` 21:04:30, `FREEZE-reject.md` 21:04:38. `review-queue.ts` — 20:18 (не тронут), `tests/review-production.test.mjs` — 19:50 (не тронут), `packages/core` — 0 записей `git status`, `packages/lease` — 0 записей.

---

## 1. Вердикт

**`FIXES PARTIALLY VERIFIED`.**

Четыре из шести заявленных правок исполнены и подтверждены чтением и прогонами: пункт монтажа §4 доставлен и **впервые измерен на живой композиции** (F1), guard поднят (F3), формулировка исправлена (F4), якорь переставлен на писателя (F8), слот `W-PRODPIN` записан (F6), F9 осознанно не взят. Две правки **не** подтверждаются:

1. **F5 (`NOT VERIFIED`, MINOR) — исправление ушло в неверную сторону.** «50» ложно, верно **52**: `reviewId = \`R-${randomUUID()}\`` (`review-queue.ts:1797`) — это **38** символов, а не 36; `review-reject:` 14 + 38 = **52**, `artifactId` = **89**. Две документные правки (и три не тронутых файла) закрепили неверное число.
2. **F2 (`PARTIAL`, MINOR).** Сама строка R-84 исправлена верно (дефект живой на ординарном пути, арифметика 28 ⇒ 65, следствие `reconcile.ts:597-602`, триггер достижим), но в ней остались два неверных утверждения: «ни один тест не покрывает ветку `-recovered-complete-`» (покрывает — `tests/claim-saga.test.mjs:623-656`, с коротким `op-1`) и то же «50».

**Новых дефектов уровня BLOCKER/MAJOR нет.** Три MINOR и три NIT, из них один MINOR **внесён** правкой F1 (счётчики опубликованы, но `composed()`/`stats()` новой поверхности лгут после `stop()`), один MINOR — расширенным утверждением правки F3, один MINOR — направлением правки F5. Новые находки — в §4.

---

## 2. Команды и их результаты

| Команда | exit | Наблюдение |
|---|---|---|
| `node --test tests/stage4-gate.test.mjs` | **0** | `tests 6 / pass 6 / fail 0` |
| `node --test tests/reject-continuation.test.mjs` | **0** | `tests 18 / pass 18 / fail 0` |
| `node --test tests/scheduler-events.test.mjs` | **0** | `tests 10 / pass 10 / fail 0` |
| `node --test tests/recovery-composition.test.mjs` | **0** | `tests 7 / pass 7 / fail 0` |
| `node --test tests/controller-reconcile-order.test.mjs` | **0** | `tests 5 / pass 5 / fail 0` |
| `node --test tests/lease.test.mjs` | **0** | `tests 25 / pass 25 / fail 0` |
| `node --test tests/plan-mutation.test.mjs` | **0** | `tests 72 / pass 72 / fail 0` |
| `node --test` × ещё 12 сюит (ниже) | **0** | app-subsystems 1/1, app-store 3/3, app-lifecycle 2/2, boundaries 32/32, review-reject-continuation 11/11, attempt-head-window 7/7, claim-adoption 5/5, worker-production 7/7, review-production 17/17, recovery-scenarios 9/9, integration-production 11/11, claim-saga 32/32 |
| `corepack pnpm run typecheck` (packages/controller) | **0** | `tsc --noEmit -p tsconfig.json`, новых ошибок нет |
| `corepack pnpm run typecheck` (packages/execution) | **0** | там же, где правки `reconcile.ts`/`review-queue.ts`/`worker.ts` |
| `node .tmp/runtime-composition/probe-headrepair.mjs` (мой, §5) | **0** | `surface after the second activation: {"headsHealed":1,"headsUnwitnessed":0}` |
| `node .tmp/runtime-composition/probe-composed.mjs` (мой, §4-N1) | **0** | после `stop()`: `reviewPath.composed=false`, `rejectContinuation.composed()=true` |
| `node -e` длины ключа | **0** | `uuid 36`, `reviewId 38`, `preFixKey 52`, `artifactId 89` |
| `git status --porcelain packages/core` / `packages/lease` | **0** | пусто / пусто |
| `git diff -- tests/review-production.test.mjs` | 0 | ровно аллокаторная миграция + два пина reject-плеча (совпадает с дельтой 7) |

**Гонка сборки была и названа.** Первый заход (21:08) упал на загрузке четырёх файлов: `Error: domain tests: missing build output: packages/execution/lib/index.js` (`tests/lib/fixtures.mjs:35`) — это запрещённая брифом параллельная сборка Lead'а, а не дефект. После появления `packages/*/lib/index.js` (21:09:02) те же файлы прогнаны заново — таблица выше. Ни одного `ERR_MODULE_NOT_FOUND` в чистых прогонах.

---

## 3. Таблица по находкам

| Находка | Вердикт | Доказательство |
|---|---|---|
| **F1** — пункт монтажа §4: поверхность публикует `rejectContinuation` и `headRepair`, `lease.reconcileReport` не тронут, типы сходятся | **VERIFIED** (+ N1, N5) | Интерфейс `app.ts:844-863`; объявления `:1051`, `:1059-1062`; возвращаемый объект `:1849-1863` (геттер `:1861-1863`); хук активации `:2157-2175` (`const recovery = await recoverUnfinishedWork()` `:2166` → `headRepair = Object.freeze({headsHealed: recovery.headsHealed, …})` `:2167-2170`); значения — из прохода (`reconcile.ts:617-632`), а не константа. `reconcileReport` по-прежнему ровно `{operations, leases}` (`app.ts:2171-2174`), `packages/lease` не изменён. Шесть пинов прочитаны и зелены: `recovery-composition.test.mjs:345` (`deepEqual(Object.keys(report).sort(), ['leases','operations'])`), `:399` (`deepEqual(second, {operations: 0, leases: 0})`), `controller-reconcile-order.test.mjs:154`, `:290`, `lease.test.mjs:590`, `plan-mutation.test.mjs:1193`. Typecheck обоих пакетов — exit 0. **Достижимость доказана прогоном** (§5): `headsHealed: 1` через `createMyWorkApplication`. |
| **F3** — guard `kind !== 'worker'` поднят выше `!registered` | **VERIFIED** (+ N2) | `reject-continuation.ts:350` (`if (admission.kind !== 'worker') return undefined`) стоит **до** `:352` (`if (!registered)`), запись `NO_WORKTREE` — `:353-364`. Новый достижимый путь безопасен: решение `kind:'review'` уходит в маршрутизатор (`app.ts:1582-1586`), а тот на не-`worker` отвечает `unrouted`/`CLAIM_UNROUTED_KIND` без записи и без claim (`admission-routing.ts:497-503`). Недостижимой стала ровно запись `NO_WORKTREE` для не-`worker` — то есть дефект. Теста, различающего порядок, **нет**: случай (б) `tests/reject-continuation.test.mjs:448-463` подан на фикстуре **со** строкой привязки (`registered = true`) и зелен при обоих порядках; случай (г) `:535-548` — worker-решение. |
| **F4** — формулировка «сага §9 не вызывается вовсе» заменена точной | **VERIFIED** (+ N7) | `app.ts:1571-1576`: «the **routing's** §9 claim is never invoked … (The worker's own `saga.claim` still runs, and it is what adopts the attempt and projects the task … "no claim at all" would be false.)». Подтверждено исходником: `worker.ts:1147-1163` (`saga.claim({… attemptId: admission.attemptId …})`), `reject-continuation.ts:380-392` (проекция — §9), `service.ts:1058-1077` (шаг 4 → `projected`, шаг 5 → `completed`). |
| **F8** — якорь `task.ready` переставлен с `:2352` на `:2367` | **VERIFIED** (+ N4) | `scheduler-events.ts:99` называет `packages/execution/src/review-queue.ts:2367`; это **писатель**: `review-queue.ts:2367` — `const reopened = await moveTask(claim.taskId, 'ready', meta)`. Пин — `tests/scheduler-events.test.mjs:280-284` (`/review-queue\.ts:2367/`), сюита 10/10. Вакуумности нет в узком смысле (пин упадёт при смене строки), но **доказать**, что `:2367` — код, тест не может: запись `task.ready` имеет `kind: 'none'`, а цикл проверки якорей через `lineHasLiteralInCode` (`:371-382`) проходит только по `kind === 'producer'`. |
| **F2** — исправлена регистрация `R-84`, а не дефект | **PARTIAL** | Верно: дефект **живой на ординарном пути** (`01-MASTER-PLAN.md:603`); `record` даёт `artifactId = \`${auditId}-artifact\`` (`service.ts:452`), суффикс `-recovered-complete-XXXXXXXX` (28) — `service.ts:1564`; ключ `scheduler-claim:T-1:r1:Neo-1` = 28 ⇒ 65 > 64 (`evidence/src/metadata.ts:40`, `:112-116`); `reconcile.ts:597-602` зовёт `saga.recover` без `try/catch` — бросок валит активацию. **Триггер достижим, как записано:** `reconcileClaim` даёт `action: 'complete'` при `assignee === claimant && attemptExists` (`core/src/claim.ts:60-62`), состояние `projected` пишет сам шаг 4 (`service.ts:1058-1067`, его же комментарий называет это окно), проход берёт его из `openIntents` (`reconcile.ts:597`); проба pass 1 (`probe-opid.mjs`) воспроизвела бросок ровно на этом состоянии. **Неверно в строке:** (а) «ни один тест не покрывает ветку `-recovered-complete-`» — покрывает: `tests/claim-saga.test.mjs:623-656` (`recovered.reconciliation.action === 'complete'`, состояние `recovered`, шаги `…projection:applied, complete:applied`), зелено 32/32, потому что `op-1` + 37 = 41 ≤ 64; не покрыт **переполняющий** id, а не ветка; (б) «50» (см. F5). |
| **F5** — «52» заменено на «50» в двух документах | **NOT VERIFIED** | Верно **52**, и правка внесла ложь в два документа. `reviewId: \`R-${randomUUID()}\`` (`review-queue.ts:1797`) ⇒ 2 + 36 = **38**; ключ `review-reject:<reviewId>` = 14 + 38 = **52**; `artifactId` = 52 + 37 = **89**. Замер: `node -e` → `uuid 36 / reviewId 38 / preFixKey 52 / artifactId 89`, exit 0; реальные id из прогонов автора — `gate-run.log:1693 R-558e4413-700a-4842-9622-9d8b921ceeff len=38`, `w-e2e-run.txt:1 R-d80b47df-… len=38` (все пять — 38). Нынешние «50» стоят в: `01-MASTER-PLAN.md:603`, `evidence/runtime-composition-reject-slice.md:53` (обе правлены батчем), `review-queue.ts:2299`, `tests/review-reject-continuation.test.mjs:392`, `tests/stage4-gate.test.mjs:1386`. Скобка «(`review-reject:` 14 + `R-<uuid>` 36)» арифметически невозможна: `R-<uuid>` при 36-символьном uuid = 38. Вывод «> 27» не меняется. |
| **F6** — слот `W-PRODPIN` для `tests/review-production.test.mjs` записан как «Дельта 7» | **VERIFIED** | `FREEZE-reject.md:308` называет файл, слот и причину; `git diff -- tests/review-production.test.mjs` показывает ровно то, что дельта описывает: `allocator.allocate({ key: 'attempt-worktree' })` + `createAttemptWorktreeMigration` в `openDatabase` (ключ совпадает с боевым `app.ts:282`), и два пина reject-плеча сдвинуты (`['reviewing','changes-requested','ready']`, состояние `ready`); сюита 17/17, exit 0. mtime файла 19:50 — батч после ревью его не трогал, дельта лишь догоняет прежнюю правку слота. |
| **F9** — 12 hex вместо 13 | **VERIFIED как «не взят»** | `review-queue.ts:2304` — `…replace(/-/g, '').slice(0, 12)`; комментарий `:2300-2301` прямо говорит «twelve characters»; mtime файла 20:18, после ревью не менялся. Ни правки, ни записанного отказа — как и сказано в задании. |

---

## 4. Новые дефекты, внесённые правками

### N1 — MINOR. Новая поверхность лжёт после `stop()`: `composed()` и `stats()` переживают разборку композиции

- `app.ts:1852-1856`: `rejectContinuation: Object.freeze({ composed: () => rejectContinuation !== undefined, … stats: () => rejectContinuation?.stats() })`; докблок `:852` определяет `composed()` как «Whether the review path exists — a rejection is what registers what this continues».
- `clearComposition()` (`app.ts:1697-1722`) обнуляет `reviewLaunch` (`:1709`) и `integration` (`:1710`), но **не** `rejectContinuation`: он объявлен рядом (`:1051`) и живёт до следующего `openStores`.
- Следствие: после `stop()` (и после неудачного `start()` поверх удачной активации) `app.rejectContinuation.composed()` возвращает `true`, тогда как `app.reviewPath.composed === false` — два ответа на один и тот же вопрос расходятся, причём новый врёт в сторону «путь есть». То же для `stats()`: он отдаёт снимок счётчиков, хотя докблок обещает `undefined`, «when nothing is composed».
- Демонстрация: `node .tmp/runtime-composition/probe-composed.mjs` → exit 0, `after start: reviewPath.composed=true rejectContinuation.composed()=true`; `after stop: reviewPath.composed=false rejectContinuation.composed()=true`; `stats(): {"continued":0,…,"retained":0,"capacity":64}`.
- Почему это не поймано: ни один тест не читает новую поверхность (см. §5) — правка F1 добавила ровно тот код, который никто не проверяет.
- Минимальная правка: либо добавить `rejectContinuation = undefined` в `clearComposition()` (но тогда пропадут записи, которые, как и у `worker`, — свидетельство сделанного), либо честно вывести ответ из живой композиции: `composed: () => rejectContinuation !== undefined && reviewLaunch !== undefined`. Второе сохраняет кольцо записей.

### N2 — MINOR (латентный). Новый комментарий правки F3 утверждает больше, чем делает код

- `reject-continuation.ts:345-349` (текст, добавленный правкой): «the guard therefore stands before **every refusal this surface can record**, not only before the ones on the happy path».
- Это неверно для ветки чтения: `:329-340` — `catch` вокруг `handle.transaction`, который пишет `record({outcome: 'failed', code: 'ATTEMPT_UNREADABLE'})` **до** guard'а и для любого `kind`. Решение `kind:'review'` в этой ветке по-прежнему «заглатывается»: сток (`app.ts:1584`) на запись делает `return`, и review-решение не доходит ни до review-пути, ни до маршрутизатора.
- То есть цель правки («докблок: review-решение проходит нетронутым» верен **и в этой ветке**) достигнута для ветки `!registered`, но фраза «every refusal» — новая универсалия, которая не выполняется в соседней ветке того же метода. Достижимость латентна (нужен отказ чтения durable-состояния), как и у F3; но это ровно тот класс «предложение, переставшее быть правдой», за который pass 1 выписал F4.
- Минимальная правка: сузить комментарий до «before every `refused` this surface records» либо поднять guard выше `catch` (тогда решение review вообще не читается модулем).

### N3 — MINOR. Правка F5 внесена в неверную сторону (детали и доказательства — в таблице, строка F5)

Два документа были приведены к числу, которое неверно; истинное число — 52. Это единственная правка батча, которая **ухудшила** состояние: до неё документы говорили верно, а расхождение было с комментариями кода (которые тоже неверны и не исправлены).

### N4 — NIT. Тест F8 противоречит сам себе, и его якорь остаётся непроверяемым

- `tests/scheduler-events.test.mjs:269` (проза, добавленная тем же батчем) называет писателя `packages/execution/src/review-queue.ts:2352` — то есть **комментарий** ветки `absent` (`review-queue.ts:2351-2356`), тогда как утверждение ниже (`:282`) требует `:2367`. Файл цитирует обе строки.
- Проверка якоря — сопоставление регулярного выражения со строкой инвентаря; для записи с `kind:'none'` механизм `lineHasLiteralInCode` (`:352-382`) не применяется, поэтому тест не может отличить писателя от комментария — именно это и позволяло F8 жить. Якорь верен **по чтению исходника**, а не по тесту.

### N5 — NIT. Докблок `headRepair` переоценивает нулевой снимок

- `app.ts:1056-1057`: «a zeroed snapshot means the pass ran and found nothing to finish, which is a different answer from "no pass has run"». На пассивном контроллере (и до `start()`) начальное `0/0` означает ровно «прохода не было»; различить эти два состояния можно только по `lease.info()`/`admitting`. Формулировку стоит сузить: «zeroed after an activation means…».

### N6 — NIT (наблюдение). Две формы отсутствия на одной поверхности

- `entries()` отдаёт `Object.freeze([])`, `stats()` — `undefined`, когда поверхность не собрана (`app.ts:1854-1855`), тогда как соседний `attempts` отдаёт `EMPTY_ATTEMPT_LAUNCH_STATS` (`:1847`). Задокументировано, но заставляет потребителя обрабатывать две разные формы «пусто» на одном объекте.

### N7 — NIT (остаток, не внесён правкой). Отвергнутое утверждение F4 осталось в критерии приёмки

- `evidence/runtime-composition-reject.md:153` (критерий 4) по-прежнему: «сага §9 для решения о продолжении **не вызывается вовсе** (… `claim.commands.length` не растёт)». Правка F4 тронула `app.ts`, но не нормативный текст, которым шаг принимается; дельта 5 FREEZE опровергает его тем же измерением.

---

## 5. Честное заявление о наблюдаемости F1

**Ни один тест не доказывает, что новая поверхность несёт ненулевые значения.** Поиск: `grep -i 'headrepair'` по `tests/**/*.mjs` → единственное совпадение — строка сообщения об ошибке `createRejectContinuation` (`tests/reject-continuation.test.mjs:64`); `app.rejectContinuation` → 0 совпадений; `grep 'headRepair|\.rejectContinuation\b'` по `packages/**/*.ts` → только `app.ts`. То есть обе новые величины **опубликованы и не потребляются никем** в репозитории.

Замечание pass 1 остаётся в силе и после правки: `tests/attempt-head-window.test.mjs` строит **свой** реконсилер и **свой** читатель свидетеля (`:589-603`, с вторым источником — gate results), а композиция монтирует другой (`app.ts:1469-1495`, только тело `worker-report`) — сюита не может краснеть на ошибке композиционного читателя. `tests/recovery-scenarios.test.mjs:766` проверяет лишь наличие ключей в отчёте восстановления.

**Но «только проводка» — тоже неверно.** Я провёл собственный прогон на живой композиции: `.tmp/runtime-composition/probe-headrepair.mjs` (exit 0) открывает `createMyWorkApplication` на временном доме под `.tmp/`, сеет окно `R-80` (попытка `running` → `settleAttempt` → `completed`; строка `attempt_worktree` с `head_sha NULL`; артефакт `worker-report` с `worktree.headShaRead`), делает `stop()`/`start()` и читает поверхность:

```
surface before the window exists: {"headsHealed":0,"headsUnwitnessed":0}
rejectContinuation.composed() on a bare deployment: false
settleAttempt = true
binding before the pass: {"head_sha":null,"settled_at":null}
surface after the second activation: {"headsHealed":1,"headsUnwitnessed":0}
lease.reconcileReport: {"operations":0,"leases":0}
binding after the pass: {"head_sha":"aaaa…aaaa","settled_at":1500}
healed to the witnessed head: true
stamp is the settlement's own: true
```

Итог по F1: **значения несутся проходом, а не константой, и достижимы из собранного приложения — это доказано прогоном**. Чего нет: регрессионной защиты. Пункт монтажа §4 остаётся без теста, поэтому любой будущий сбой композиционного читателя (или сброс в `clearComposition`) не покраснит ни одну сюиту — что и демонстрирует N1.

---

## 6. Что искал и не нашёл

**Не найдено** (проверено, дефекта нет):

1. **Ничего не добавлено в `lease.reconcileReport`** — `app.ts:2171-2174` возвращает ровно `{operations, leases}`; `packages/lease` не изменён (0 записей `git status`); шесть пинов прочитаны дословно и зелены (номера выше).
2. **Обход по ключам поверхности приложения.** Искал потребителя, который перечисляет ключи или раскрывает поверхность целиком (`Object.keys(app…)`, `{...app}`, `{...application}`) — совпадений по `tests/**/*.mjs` нет; нашлись только спреды под-объектов (`app.lease.reconcileReport`, `app.stallDetection`, `app.admissionRouting.stats()`), которые правка не задевает. Ловушка «геттер, раскрытый спредом до `start()`», никого не задела.
3. **Типы.** `tsc --noEmit` для `packages/controller` и `packages/execution` — exit 0; литерал возвращается в функции с объявленным `: MyWorkApplication` (`app.ts:915`), поэтому лишние/недостающие поля были бы ошибкой компиляции. Новые типы `RejectContinuationRecord`/`RejectContinuationStats` экспортированы баррелем (`index.ts`, дифф +22) и импортированы в `app.ts` как `type` (совместимо с `verbatimModuleSyntax`).
4. **Новые недостижимые ветки после F3.** Единственная ставшая недостижимой ветка — `NO_WORKTREE` для не-`worker` (это и был дефект). Новый достижимый путь (`kind:'review'`, живой наследник без строки) ведёт в `unrouted`/`CLAIM_UNROUTED_KIND` без записи и без claim (`admission-routing.ts:497-503`) — то есть ровно туда, куда требует критерий 7; вреда нет.
5. **Ослабление пинов в `tests/review-production.test.mjs`** (F6/дельта 7): два сдвинутых утверждения стали строже (три хода вместо двух, `ready` вместо `changes-requested`), добавленная миграция — та же, что монтирует боевой корень (`app.ts:282`, ключ `attempt-worktree`); сюита 17/17.
6. **Мусор и чужие файлы:** `packages/core/**` и `packages/lease/**` — чисто; `packages/controller/src/{scheduler-arming,integration,review-launch}.ts`, `packages/execution/src/{instance-binding,attempt-run,attempt-context}.ts`, `packages/gate-runner/**` — не изменены (набор `git status` совпадает с pass 1); `*.orig/*.bak/*.sqlite` в `packages/`, `tests/` не появились (в `.tmp/` лежит только мой пробник и `app.ts.orig` от 05.10 — вне индекса).

**Осталось непроверенным и почему:** полный `corepack pnpm run check` (запрет брифа — его прямо сейчас гоняет Lead; мои прогоны шли после того, как `lib/` появился, и гонки не встретили); F3-порядок не различается ни одним тестом (сказано в таблице); `headsHealed` через композицию не проверяется сюитой — проверен моим пробником (§5), но это не регрессия; поведение живой раскладки `bd` для R-84 не проверялось (живой профиль и леджер запрещены).

---

## 7. Что делать дальше (для Lead'а, по убыванию)

1. **Откатить число F5:** «50» → «52» в `01-MASTER-PLAN.md:603` и `evidence/runtime-composition-reject-slice.md:53`; заодно исправить три оставшихся места (`review-queue.ts:2299`, `tests/review-reject-continuation.test.mjs:392`, `tests/stage4-gate.test.mjs:1386`) и невозможную скобку «14 + `R-<uuid>` 36».
2. **Починить N1** (одна строка в `clearComposition()` или вывод `composed()` из живой композиции) — иначе новая поверхность даёт неверный ответ после каждого `stop()`.
3. **Сузить N2** (комментарий) и **уточнить F2**: ветку `-recovered-complete-` покрывает `claim-saga.test.mjs:623`, не покрыт переполняющий идентификатор — тест на самом коротком боевом ключе (28) остаётся нужен.
4. **Закрыть N4/N7** — строка `:2352` в комментарии теста и «не вызывается вовсе» в критерии 4 дизайна.

