# T09 full — D/E fixes verification (verify-fixes)

- **Режим:** verify-fixes (read-only): исходники не правились, коммитов нет, build и мутации built-артефактов не выполнялись, subagent'ов нет. Записи — только этот отчёт и `.tmp/verify-de/`.
- **Вход:** `D-review.md` (F1/F2 MAJOR, F3/F4 MINOR) и `E-review.md` (F1 MAJOR, F2–F7 MINOR, F8–F12 NIT); диспозиции — `D-integration-implementation.md` §9/§10 и `E-e2e-implementation.md` §8.
- **База на старте:** HEAD `b04d16525fdff3890e048e642f69d990a8a1be18`, B/C/D/E — незакоммичены (76 записей `git status --short`). **HEAD сдвинулся во время проверки** (Lead закоммитил B/C/D/E: `1d11781`, `14515ce`, `666ed6a`, `b002b94`, `c0d40ac`); блобы проверенных файлов до и после совпадают (`git hash-object` = `git cat-file -p HEAD:<path> | git hash-object --stdin`), поэтому прогоны относятся к тем же байтам.
- **Проверенный набор (хеши совпали с §9/§8):** `integrator.ts` `feaea918…`, `task-stop.ts` `9fb9068e…`, `tests/integration-nongit.test.mjs` `35007be1…`, `tests/work-types-e2e.test.mjs` `790cfbae…`, `tests/review-queue.test.mjs` `a39d2b77…`, `tests/review-queue.ts` `76cfa161…`; mtime исходников ≤ 04:21:39, `packages/*/lib` пересобран позже (04:37, затем build финального check).
- **Окружение:** Node **v26.13.0** (не пин 24.22.1); `node scripts/run-tests.mjs …` (isolation=none). Прогоны шли после сборки Lead'а; во время первых минут дерево пересобиралось (см. «Непроверенное»).

## Вердикт

- **D = FIXES VERIFIED.** F1–F4 исправлены в production-коде и подтверждены source-якорями и load-bearing тестами; Git-путь не изменён (43/43, `stage4-gate` доходит до `done` с 2 коммитами). Два NIT по точности отчёта/теста (ниже), ни одного нового MINOR/MAJOR.
- **E = FIXES VERIFIED.** F1–F7 и F8–F12 закрыты в `tests/work-types-e2e.test.mjs` / `review-queue.test.mjs` / отчёте; матрица 12/12, replay-gates, pins 80/80, anchors 14/14 зелёные. Один NIT: §8 F8 утверждает «before every destructuring», а один destructuring без проверки (см. ниже).
- **Совокупно: FIXES VERIFIED** (по production-поведению и доказательствам). Приёмка не заявляется — она принадлежит владельцу.

## Проверенные команды

| # | Команда | Exit | Наблюдение |
|---|---|---|---|
| 1 | `git rev-parse HEAD; git status --short` (начало / конец) | 0 | `b04d165` + 76 незакоммиченных → `c0d40ac` + 6 untracked; проверенные блобы совпадают с коммитом |
| 2 | `git hash-object` по 12 файлам D/E (§9/§8) | 0 | 12/12 совпали с заявленными хешами |
| 3 | `node scripts/run-tests.mjs tests/work-types-e2e.test.mjs tests/review-queue.test.mjs` | **0** | tests **20** / pass **20** (матрица **12**, review-queue **8**) |
| 4 | `… tests/integration-nongit.test.mjs tests/work-finish.test.mjs tests/integration-ledger.test.mjs` | **0** | tests **49** / pass **49** (16 + 29 + 4) |
| 5 | `… tests/operator-stop.test.mjs tests/integration-resume.test.mjs tests/integration-continuation.test.mjs` | **0** | tests **57** / pass **57** |
| 6 | `… tests/integration-composition.test.mjs tests/integration-production.test.mjs tests/integration-gate-continuation.test.mjs tests/stage4-gate.test.mjs` | **0** | tests **43** / pass **43**; `stage4-gate`: `approved→integrating→done`, `integration=done commits=2` |
| 7 | `… tests/app-store.test.mjs tests/instance-migration.test.mjs tests/model-request.test.mjs tests/human-decision.test.mjs` | **0** | tests **80** / pass **80** (3+7+52+18) |
| 8 | `… tests/review-queue.test.mjs tests/scheduler-events.test.mjs tests/integration-ledger.test.mjs tests/human-decision.test.mjs` | **0** | tests **40** / pass **40** (8+10+4+18) |
| 9 | `node .tmp/review-d/probe-cancelled-acceptance.mjs` (проба ревьюера) | **0** | **было** `ok:true, state:'landed'` (D-review §13) → **стало** `ok:false, FINISH_CRITERIA_UNMET, taskState:'integrating', doneTransition:false, rows:1` |
| 10 | `node .tmp/review-d/probe-cross-seam.mjs` | **0** | операторская публикация → интеграция тех же байтов: `done`, одна строка `artifact_publish` (`op-operator-publish`, v1, design-doc), `publicationOf(integrationOp) === undefined` |
| 11 | `node .tmp/review-d/probe-restart.mjs` | **0** | pending → `landed` (v1) → finalize после «рестарта» → `done`, версия 1, артефакт один |
| 12 | `node .tmp/review-d/probe-missing-deliverable.mjs` | **0** | `CONTRACT_MISMATCH/source-artifact-missing`, refusal записан в строку `landing`, задача `integrating` |
| 13 | `Select-String` по `publicationOf(` в D-коде | 0 | вызовов нет: только shape-check (`integrator.ts:962/966`) и комментарий `:1295` |

Полные батчи (289 тестов) — все exit 0; ни один тест не skipped/cancelled.

## D — по находкам

| finding | вердикт | доказательство |
|---|---|---|
| **D-F1** MAJOR — cancelled acceptance как вечный pending | **VERIFIED** | `integrator.ts:2424-2436` ждёт только `acceptance.state === 'pending'`; `none` (проекция `cancelled`) уходит в шаг 5 → `evaluateFinishCriteria` (`:2438-2447`) → `FINISH_CRITERIA_UNMET`, строка `landed`, задача `integrating`, `done`/`needs-attention` нет. Других «ожидающих» предикатов нет: `integration.ts:1468-1475`, `integration-continuation.ts:419-437`, `integration-resume.ts:1125` — все `=== 'pending'`. Тест `integration-nongit.test.mjs:280-307` ассертит код, `humanAcceptance.observed:'none'`, отсутствие `done`/`needs-attention`, `row.state==='landed'`; зелёный (батч 4). Проба ревьюера (стр. 9) воспроизводит флип старого поведения. Старый предикат («не answered/expired») вернул бы `ok/landed` ⇒ `assert.equal(refused.ok,false)` упал бы. |
| **D-F2** MAJOR — stop отвечает `already-completed` при task `integrating` | **VERIFIED** | `task-stop.ts:892-917`: после `finalize.ok` задача перечитывается, `already-completed` — только `done`; иначе `pending-stop` с `integration-finalize-incomplete:<state>` / `…-unreadable:<code>`. Ветка `already-completed` (`:1257-1277`) и escalation (`:1279-1285`) не закрывают intent как cancelled. Тест `operator-stop.test.mjs:841-901`: живой `createTaskStopEngine`, реальные store/graph, `pending-stop`/`integration-finalize-incomplete:integrating`, task `needs-attention`, intent `escalated`, строка `landed`; зелёный (батч 5). Старый код на `ok` вернул бы `already-completed` ⇒ ассерт `:895` упал бы. Существующие пины живы: «an integration that already landed is finalised and reported as already-completed» и «the real integrator finalizes a landed operation…» — оба зелёные. |
| **D-F3** MINOR — возвращённая публикация отбрасывалась | **VERIFIED** | `integrator.ts:1305-1339`: читаются и сверяются `kind`, `taskId`, `publishId`, `operationId`, `artifactId`, `hash` (`isPublishContentHash`, `^[0-9a-f]{64}$`), `version ≥ 1`, actor `{kind:'owner', id≠''}`; mismatch → `CONTRACT_MISMATCH/publication-unverified` + `noteRefusal` на открытую строку (`:1031-1039`). Тест `integration-nongit.test.mjs:434-456`: `overrideKind` ⇒ `problems:['kind:web-citation']`, `row.refusal ≠ null`, `row.state==='landing'`, task `integrating`. `publicationOf(integrationOp)` не вызывается (стр. 13), при этом cross-seam (стр. 10) и restart (стр. 11) показывают, что content-idempotent reuse операторской строки по-прежнему завершается `done` — проверка не сверх-строгая. |
| **D-F4** MINOR — три ветки без тестов | **VERIFIED** | (a) `integration-resume.test.mjs:548-577`: seeded non-Git `needs-attention` → `CAPABILITY_UNSUPPORTED/non-git-recovery-unsupported`, `git.calls==[]`, `approval.calls==[]`, recovery-строки нет, graph/revision не двинулись; (b) `operator-stop.test.mjs:634-658`: non-Git `landing` → `pending-stop`/`NON_GIT_BARRIER_REASON`, манифест 1, строка `landing`, intent `escalated`, ничего не cancelled; (c) `integration-continuation.test.mjs:320-377`: открытая non-Git строка + pending acceptance → `resumed:1, waiting:1, integrated:0`, reason `waiting for work acceptance "accept-1"`, строка открыта. Все три зелёные (батч 5); каждая падает при удалении своей ветки (ассерты на конкретный код/reason/счётчик). |

## E — по находкам

| finding | вердикт | доказательство |
|---|---|---|
| **E-F1** MAJOR — матрица не наблюдает `publishDeliverable` | **VERIFIED** | `work-types-e2e.test.mjs:1313-1365`: ровно одна строка `artifact_publish` на задачу (`length===1`, `task_id`, `kind`, `version===1`, `actor_kind==='owner'`); для `document`/`manual` — `artifact_id` **и** `content_hash` равны операторскому deliverable (`:1355-1364`, `:1529-1530`, `:1541-1542`); для `research`/`analysis` — attempt-scoped worker-report (`:1337-1340`). Ограничение сформулировано честно (`:1342-1352`): вызов порта без monkeypatching не наблюдается, доказательство — D-seam. Сам seam: `integration-nongit.test.mjs:145-191` — spy `publication.calls.length===1`, `op:'publishDeliverable'`, `operationId` интеграции, task/attempt/workspace/kind по каждой из четырёх стратегий; `:193-216` — `none` ⇒ **0** вызовов. Прогон: 12/12 + 16/16 зелёные. |
| **E-F2** MINOR — нет снапшота Git-вызовов | **VERIFIED** | `work-types-e2e.test.mjs:1771-1785`: `gitCallsBefore=[...pieces.git.calls]` и `publishedBefore=publicationRows(app)` до `integrate({strategy:'merge-no-ff'})`; после `CAPABILITY_UNSUPPORTED/integration-mode-mismatch` — `deepEqual(pieces.git.calls, gitCallsBefore)` и `deepEqual(publicationRows(app), publishedBefore)`, плюс пустые ledger/decisions/done-edges. Тест зелёный, при Git-вызове упал бы. |
| **E-F3** MINOR — «seeded state is what a crash leaves» | **VERIFIED** | Докблок `work-types-e2e.test.mjs:1663-1677`: «**synthetic post-crash-shaped** rows», NULL `evidence`/`verdict`/`approval` объяснены (completion их не читает), `graph_revision` NULL — реальная landed-форма (`:1697-1706`). То же в отчёте §5.4/§6 (`E-e2e-implementation.md:136,148`). |
| **E-F4** MINOR — противоречие про `scheduler-events` | **VERIFIED** | В отчёте нет «remains red»/«red until»; `:51`, `:145`, `:183` говорят «was red pre-fix → green 10/10»; прогон 10/10 (батч 8). |
| **E-F5** MINOR — replay не проверяет `gates: []` | **VERIFIED** | `review-queue.test.mjs:540-542`: `deepEqual([...retry.value.gates], [])` на idempotent-replay; батч 3/8 зелёный. |
| **E-F6** MINOR — stale-approval не покрыт | **VERIFIED** | Граница заявлена в §6 (`:146`): у non-Git планов нет integration approval (их гейт — work acceptance), CAS/expiry — C/D-наборы; тест не выдуман. Source: `finalizePublished` approval не читает/не запрашивает; `approval`-фейки в non-Git тестах бросают при вызове и тесты зелёные. |
| **E-F7** MINOR — пин `human-decision` не назван | **VERIFIED** | E2/§3 (`:44`, `:50`, `:108`) называют `tests/human-decision.test.mjs` (frozen `HUMAN_GATE_CHECK` vs effective `HUMAN_GATE_ACCEPTANCE_CHECK`); прогон 18/18 (батчи 7 и 8). |
| **E-F8** NIT — нет «ровно одна строка» | **VERIFIED (NIT)** | `integrationRows(app).length===1` перед destructuring: `:1313`, `:1398`, `:1408`, `:1474`, `:1493`; **но** `:1759` (`const [row] = integrationRows(app)` в missing-evidence тесте) — без проверки. См. NIT-1. |
| **E-F9** NIT — `content_hash` document/manual | **VERIFIED** | `:1360-1364` (общий блок) + `:1529-1530` (document) + `:1541-1542` (manual): `artifact_id` и `content_hash` сверены с операторским артефактом. |
| **E-F10** NIT — actor ответа | **VERIFIED** | `:1382` — `answeredBy` на возвращённой записи; `:1383-1384` — в durable `document` decision-строки; оба `deepEqual(…, OWNER)`. |
| **E-F11** NIT — gate-result только до approve | **VERIFIED** | `:1280` (до approve), `:1285` (после approve), `:1311` (после integrate) — `deepEqual(artifactRows(app,'gate-result'),[])`; финальный набор kinds исключает `gate-result` (`:1425`). |
| **E-F12** NIT — code «admitted with the passing set» | **VERIFIED** | `:1457-1465`: читается `review_claim.evidence`, `gates.length===2`, `artifact_id` обоих ref'ов `deepEqual` attempt-scoped gate-result'ам; плюс сами verdict'ы `verdict:'pass'`, `headSha===COMMIT_SHA` (`:1445-1451`). |

## Новые дефекты, внесённые фиксами

Существенных (BLOCKER/MAJOR/MINOR) нет. Два NIT:

1. **NIT-1 — отчёт E §8 F8 переоценивает покрытие.** `E-e2e-implementation.md:173` («exactly-one `integration_operation` row asserted before **every** destructuring») неверно для `tests/work-types-e2e.test.mjs:1759` — там destructuring без проверки длины (дубликат строки в этом тесте не упал бы). Поведение не затронуто; исправление — одна строка `assert.equal(integrationRows(app).length, 1)` либо сузить формулировку отчёта.
2. **NIT-2 — отчёт D §9 F1 называет «cancelled projection», а тест подаёт `state:'none'` напрямую.** `D-integration-implementation.md:404-405` и комментарий `integration-nongit.test.mjs:281-286` описывают цепочку `cancelled → none`; сам тест конфигурирует fake-порт `fakeAcceptance({state:'none'})` и проекцию не исполняет (она покрыта `work-type-plan.test.mjs:855` и чтением `work-acceptance.ts:274-282, 476-482`). Тест при этом load-bearing (старый предикат его роняет) — это неточность доказательства, не поведения.

## Непроверенное и ограничения

- **Мутационная проверка не выполнялась** (запрет на build/мутацию built-артефактов). «Упал бы на старом коде» выведено из предиката старой ветки и ассертов; для F1 дополнительно подтверждено пробой ревьюера (стр. 9): старое поведение `ok/landed`, новое — типизированный отказ.
- **Нет composed-теста «stop отменил acceptance → следующий finalize»**: тест F1 подаёт `none` через порт, а не через реальное `cancelDecision`; идемпотентность `request` после отмены (`work-acceptance.ts:480-482`: `latestDecisionOfGate` → `stateOf(cancelled)`, новый вопрос не заводится) проверена **чтением**, не тестом. Это остаточный риск C/D-стыка, не дефект фикса.
- **F2/F4(c)** используют port-double для интеграции (реальный engine/continuation, но `finalize`/`integrate` — заглушки, возвращающие реальную форму outcome). Composed-путь `createMyWorkApplication` для stop и continuation не прогонялся.
- **Полный `workspace check` мной не запускался** (гейт Lead'а). Контекст: прогон Lead'а 04:42–05:00 упал **1** раз на `tests/workspace-check.test.mjs:63` («concurrent waiters recover one dead owner…», взаимное исключение под 8 ожидающими); повтор в изоляции 5/5 дважды, финальный check — **2630/2630 fail 0**, plan/ledgers PASS. Файл вне D/E (`scripts/build-lock`/workspace-check), к фиксам отношения не имеет; отмечено как environment/flake, не как регрессия.
- **Node v26.13.0** вместо пина 24.22.1; счётчики тестов совпали с заявленными, поведение зелёное.
- **HEAD сдвинулся во время проверки** (`b04d165` → `c0d40ac`); проверенные файлы побайтно те же (хеши до/после и блобы коммита), lib пересобран Lead'ом.
- HTTP/GUI/live-profile, restart композиции с открытой non-Git строкой, конкурентная публикация — не проверялись (вне объема verify-fixes).

## Сводка (≤400 слов)

Фиксы D и E проверены по исходникам и тестам на текущем дереве; все заявленные батчи воспроизведены: **289 тестов зелёные, exit 0** (E-матрица 12/12 + review-queue 8/8; integration-nongit+work-finish+ledger 49/49; operator-stop/resume/continuation 57/57; composition/production/gate-continuation/stage4-gate 43/43; пины 80/80; anchors 40/40 в двух прогонах). Git-путь не изменён: `stage4-gate` доходит до `done` с 2 коммитами, existing `already-completed`-пины живы.

**D-F1 VERIFIED:** `finalizePublished` ждёт только `pending` (`integrator.ts:2431`); `none`/`cancelled` уходит в критерии → `FINISH_CRITERIA_UNMET`, строка `landed`, задача `integrating`, без `done`/`needs-attention`; проба ревьюера из `ok/landed` стала типизированным отказом. Других ожидающих предикатов нет. **D-F2 VERIFIED:** boundary классифицирует по графу после finalize (`task-stop.ts:892-917`); `already-completed` только `done`, иначе `pending-stop`/`integration-finalize-incomplete:<state>` с escalation, intent не cancelled; тест `operator-stop:841` на живом engine падает на старом коде. **D-F3 VERIFIED:** возвращённая публикация читается и сверяется (kind/task/publishId/operationId/artifactId/hash/version/actor), mismatch → `CONTRACT_MISMATCH/publication-unverified` с записью refusal; `publicationOf` не вызывается; cross-seam-проба показывает, что операторская публикация по-прежнему переиспользуется и даёт `done` (проверка не сверх-строгая). **D-F4 VERIFIED:** три теста (resume refusal, stop barrier, continuation waiting) существуют, непустые и зелёные.

**E-F1 VERIFIED:** матрица доказывает одну строку `artifact_publish` на задачу, привязанную `artifact_id`+`content_hash` к deliverable (document/manual — операторский артефакт), а вызов порта доказан D-seam spy: ровно один `publishDeliverable` на каждую публикующую стратегию и ноль для `none`; ограничение без monkeypatching заявлено честно. **E-F2–E-F7 VERIFIED:** снапшот Git-лога, честная формулировка synthetic post-crash seed, снятое противоречие про scheduler-events, `retry.gates=[]`, граница stale-approval без выдуманного гейта, пин human-decision 18/18. **E-F8–F12 VERIFIED** как ассерты (единственная неточность — §8 F8 «before every destructuring» при `:1759`).

Новых дефектов уровня MINOR+ нет; два NIT — переоценка покрытия в §8 F8 и слово «projection» в §9 F1. Ограничения: мутации не запускались (запрет), F1/F2 — unit-seam с port-double (нет composed stop→cancel→finalize), полный gate — за Lead'ом (2630/2630 после одного lock-flake вне D/E). Приёмка не заявляется.
