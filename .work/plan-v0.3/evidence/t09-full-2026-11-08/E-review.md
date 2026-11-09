# T09 full — Slice E review (six-type headless E2E + plan-scoped review admission)

- **Режим:** review (read-only). Никаких правок исходников, коммитов, push, subagent'ов, записей в board/live-profile.
- **Цель ревью:** `tests/work-types-e2e.test.mjs` (новый), `packages/execution/src/review-queue.ts` (plan-scoped review admission), `tests/review-queue.test.mjs` (новые тесты), отчёт `E-e2e-implementation.md` как CLAIM, плюс read-only проверка пинов.
- **База:** HEAD `b04d16525fdff3890e048e642f69d990a8a1be18`; B/C/D — незакоммичены в общей рабочей копии.
- **Зафиксированные хеши:** `tests/work-types-e2e.test.mjs` = `1b2ffd920d6c51c812b4849a1290f694025a981a`; `packages/execution/src/review-queue.ts` = `76cfa161794a87e84868d39a3c030a1f1e838faa`; `tests/review-queue.test.mjs` = `49c5757092617f31719ab9d44dcda30ae4ab1cff`. Все три совпадают с §4 отчёта E и не менялись за время ревью.
- **Отчёт E — движущаяся цель:** при первом чтении 7 002 байта (02:31), затем 22 192 байта / hash `36ac850489179cf4f5c0dd6c421918f8fe89f3d4` (03:47:08). Ревью относится к версии `36ac85`; если отчёт продолжит меняться, его надо пере-базировать. Это не дефект кода, но это факт о доказательстве.

## Вердикт

**PASS WITH FINDINGS.** Матрица шести типов реально поднимает production-композицию (`createMyWorkApplication` + SQLite + evidence store + app-вербы), 12/12 зелёные; relaxation в `review-queue.ts` действительно plan-scoped, `git-merge` сохраняет строгую проверку, negative control красный; миграционные пины обновлены структурно и зелёные. Production-дефекта в правках E не найдено. Главная находка — **MAJOR-пробел в доказательстве**: для `document`/`manual` матрица не доказывает, что интегратор действительно вызвал `publishDeliverable` (операторская строка `artifact_publish` уже существует, поэтому «reuse» неотличим от «пропуска»). Остальное — MINOR/NIT по полноте и точности отчёта/тестов.

## Проверенные команды

Окружение: pinned Node **v24.22.1** (`C:/Users/Dmitry/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin` первым в `PATH`), `TEMP/TMP` = `C:\Users\Dmitry\AppData\Local\Temp`, `npm_execpath` = pnpm JS entry. Build я **не запускал** (read-only), тесты шли на собранном `lib/` (контроллер `lib/index.js` 03:37/03:45/03:58 — в дереве параллельно шла пересборка другим агентом).

| # | Команда | Exit | Наблюдение |
| --- | --- | --- | --- |
| 1 | `git rev-parse HEAD` | 0 | `b04d16525fdff3890e048e642f69d990a8a1be18` — E не коммитил, HEAD не двигался |
| 2 | `git hash-object` по 11 файлам §4 отчёта | 0 | все 11 совпали; E-файлы стабильны (см. шапку) |
| 3 | `node scripts/run-tests.mjs tests/work-types-e2e.test.mjs` | **0** | tests **12**, pass **12**, fail 0, 26 118 ms. Счёт совпадает с отчётом (12/12), длительность — нет (у отчёта 21 440 / 22 373 ms) |
| 4 | `node scripts/run-tests.mjs tests/app-store.test.mjs tests/instance-migration.test.mjs` | **0** | tests **10**, pass **10**, fail 0 (app-store 3 + instance 7) |
| 5 | `node scripts/run-tests.mjs tests/model-request.test.mjs tests/human-decision.test.mjs` | **0** | tests **70**, pass **70**, fail 0 (model-request 52 + human-decision 18) |
| 6 | `node scripts/run-tests.mjs tests/review-queue.test.mjs` | **0** | tests **8**, pass **8**, fail 0 (2 новых + 6 прежних) |
| 7 | `node scripts/run-tests.mjs tests/scheduler-events.test.mjs tests/integration-ledger.test.mjs` | **0** | tests **14**, pass **14** (10 scheduler-events + 4 integration-ledger); «красный» якорь из отчёта зелёный |
| 8 | `node scripts/run-tests.mjs tests/review-queue.test.mjs tests/review-production.test.mjs tests/integration-composition.test.mjs tests/integration-production.test.mjs tests/stage4-gate.test.mjs` | **0** | tests **62**, pass **62**, fail 0, 37 016 ms — совпадает с §3(4) отчёта (62 / 37 098 ms) |
| 8а | та же команда, первый прогон | **1** | tests 45, pass 44, fail 1 — `Error: missing build output: packages/worktree-adapter/lib/index.js` (параллельный агент удалял/собирал `lib/`); после пересборки — строка 8. Это окружение, не дефект |
| 9 | `node scripts/run-tests.mjs tests/integration-composition.test.mjs` | **0** | tests **18**, pass **18** — файл, падавший в 8а на import-стадии, зелёный |
| 10 | `git status --short -- README.md .work/plan-v0.3/28-FULL-T09-2026-11-08.md scripts/smoke.mjs tests/scheduler-events.test.mjs` | 0 | README не изменён; план — untracked (в отчёте E заявлен нетронутым); `scripts/smoke.mjs` изменён (D-зона); `tests/scheduler-events.test.mjs` не менялся |
| 11 | `git diff -- packages/execution/src/review-queue.ts` | 0 | ровно два hunk'а: E-admission `:2150-2182` и B-successor `:2696-2731` (заявлен в B §D2); других правок нет |

Не запускались (и это указано в «осталось непроверенным»): полный `node … check`, build, `scripts/smoke.mjs`, `tests/integration-nongit.test.mjs`, C/D-наборы, мутации.

## Findings

### F1 — MAJOR: матрица не доказывает, что `document`/`manual` публикует интегратор, а не только оператор

`tests/work-types-e2e.test.mjs:1283-1340` (операторская публикация `:1286-1294`, проверки `artifact_publish` `:1313-1339`); отчёт `E-e2e-implementation.md:26-27,125`.

Для `document`/`manual` тест публикует `design-doc`/`manual-receipt` **оператором** через `app.publishEvidence`, затем `integrate` и проверяет `publications.length === 1`, `version === 1`, `kind`, `operation_id === publish:<type>:<attempt>`, `actor_kind === 'owner'`. Это доказывает наличие операторской строки, но **не** то, что интегратор вызвал `publishDeliverable`. Если регрессия уберёт публикацию для `manual-receipt` (или для `document`), оставив переход ledger `landing → landed` и запрос acceptance, все проверки останутся зелёными: операторская строка уже есть, `FINISH_CRITERIA` видит требуемый артефакт и answered acceptance, `integration_operation` приходит в `done`, Git-вызовов нет. То есть «reused by integrate» из таблицы отчёта и §5.2 («whether the assertions pin the reuse … rather than just 'a row exists'») не доказано. Production-поведение при этом, вероятно, корректно и покрыто `tests/integration-nongit.test.mjs` (manual с seeded-артефактом) и C-тестами публикации, поэтому это пробел E-матрицы, а не найденный production-баг.

**Минимальный фикс:** записать вызов production-порта публикации — обернуть `app.evidence.artifacts.get` для deliverable-kind (или `artifactPublication`, если composition даст seam), и утверждать, что `publishDeliverable` вызван с `operationId` интеграции и вернул операторскую строку (`publishId`/`hash`). Альтернатива — отдельный spy-порт в фикстуре, но без правки production-композиции это сложно; можно также утверждать, что операторская строка **прочитана** интегратором (счётчик `get`).

### F2 — MINOR: wrong-mode тест не проверяет отсутствие Git-вызова, хотя отчёт это заявляет

`tests/work-types-e2e.test.mjs:1689-1712`; отчёт `:38` («creates no … Git call») и `:144` («asserts no … Git effect»).

Тест проверяет отсутствие ledger-строки, публикации, acceptance-вопроса, done-edge и неизменность task `approved`, но **не** снимает `pieces.git.calls`. Код действительно отказывает до Git (`integrator.ts:2688-2710`, `admit` для non-Git не читает Git), поэтому утверждение отчёта сейчас истинно, но assertion не способен упасть на будущей регрессии «Git-вызов до проверки режима». Это ровно тот класс, который план называет «no silent reuse Git-пути».

**Минимальный фикс:** как в `runAcceptanceScenario:1297,1303` — `const before = [...pieces.git.calls]` до `app.integration.integrate`, затем `assert.deepEqual(pieces.git.calls, before, '… no Git call')`.

### F3 — MINOR: «seeded state is what a crash leaves» не соответствует содержимому seed

`tests/work-types-e2e.test.mjs:1622-1628` (review_claim: `evidence`, `verdict`, `approval` = NULL, `state='approved'`), `:1633-1654` (integration_operation: `graph_revision` = NULL, Git-поля NULL); отчёт `:37`, `:127`.

Сам отказ `FINISH_CRITERIA_UNMET` настоящий: `finalize` вызывает production `finishCriteria`, acceptance отвечен через `app.humanDecisions`, ledger-строка open. Но заявление «the seeded durable state is what a crash leaves» неверно в деталях: композиция не пишет `approved`-review с NULL `evidence`/`verdict` и не пишет `landed`-операцию без `graph_revision`. Это синтетические строки, достаточные для refusal-теста, но не «снимок краша».

**Минимальный фикс:** засеять реалистичные `evidence`/`verdict` JSON (refs на вставленные артефакты) и `graph_revision` интегрирующей ревизии — либо переформулировать отчёт: «synthetic post-crash-shaped rows, not a byte-for-byte crash snapshot».

### F4 — MINOR: отчёт противоречит сам себе про `scheduler-events`

`E-e2e-implementation.md:136` («`tests/scheduler-events.test.mjs` remains red until D fixes …») против `:5`, `:49`, `:69`, `:147` (10/10 green). Я прогнал: 10 scheduler-events + 4 integration-ledger = **14/14 green** (exit 0).

**Минимальный фикс:** удалить/обновить устаревший bullet `:136`; он вводит Lead'а в заблуждение о остаточном красном пине.

### F5 — MINOR: replay-ветка review admission не утверждает `gates: []`

`tests/review-queue.test.mjs:532-539`; отчёт `:141` («`gates: []` is returned on both fresh and idempotent-replay outcomes»).

Первый вызов проверяет `requested.value.gates` пустым (`:518`), retry — только `created:false` и тот же `reviewId` (`:538-539`); `retry.value.gates` не проверяется. Мутация, возвращающая пустые gates только на fresh-ветке, пройдёт. Код сейчас возвращает `admittedGates` в обеих ветках (`review-queue.ts:2224,2261`), так что это пробел теста.

**Минимальный фикс:** `assert.deepEqual([...retry.value.gates], [])`.

### F6 — MINOR: refusal-половина не покрывает stale-approval, названный планом

План 28 §E1 (`:70`) называет «stale approval/чужой actor ⇒ typed refusal»; `tests/work-types-e2e.test.mjs:1551-1585` покрывает forged actor (`CONTRACT_MISMATCH`), foreign workspace (`SECURITY_DENIED`) и expired, но не stale `expectedRevision`/устаревшее approval. Для non-Git finalize намеренно не пере-выводит Git-currency, а stale-answer CAS покрыт `tests/human-decision.test.mjs`, поэтому production-пробел не заявляю; но acceptance-матрица неполна относительно формулировки плана.

**Минимальный фикс:** ответить с устаревшей `expectedRevision` и утверждать `STALE_REVISION` при pending-вопросе; либо явно записать в отчёте, что stale-answer — покрытие C/`human-decision`, не E.

### F7 — MINOR: E2-пин `human-decision` не назван в отчёте E

План 28 §E2 и задание ревью называют `tests/human-decision.test.mjs` (frozen vs effective gate CHECK); отчёт `E-e2e-implementation.md:43-49` перечисляет smoke/app-store/model-request/instance-migration, но не human-decision. Я прогнал: **18/18 green** (в паре с model-request 70/70); тест корректно разделяет frozen `HUMAN_GATE_CHECK` и effective `HUMAN_GATE_ACCEPTANCE_CHECK`, не ослаблен.

**Минимальный фикс:** добавить human-decision в read-only pin-list/команды отчёта (или явно сказать, что он C-owned и проверен отдельно).

### F8 — NIT: нет утверждения «ровно одна строка ledger» перед destructuring

`tests/work-types-e2e.test.mjs:1306` (`const [openRow] = integrationRows(app)`) и `:1377` (`const [finalRow]`). Дубликат `integration_operation` с той же стратегией не упадёт (граф-переход один, но ledger-строк могло бы стать две).

**Минимальный фикс:** `assert.equal(integrationRows(app).length, 1)` до destructuring (и, при желании, `attemptRows` — тоже).

### F9 — NIT: `content_hash` строки публикации не сверяется для `document`/`manual`

`tests/work-types-e2e.test.mjs:1288-1293` и `:1337-1339`: проверяются `version`/`kind`/`operation_id` и `published.artifact.hash`, но не `artifact_publish.content_hash`. Для `research`/`analysis` сверка есть (`:1331`). Ошибочный `content_hash` в строке операторской публикации пройдёт E-матрицу (C-тесты это ловят).

**Минимальный фикс:** `assert.equal(publications[0].content_hash, publishedArtifact.hash)` (или `published.artifact.hash`).

### F10 — NIT: actor отвеченного acceptance не проверяется

`tests/work-types-e2e.test.mjs:1354-1355`: ответ отправлен с `OWNER`, но durable-строка/`document` не проверяет, что актёр — owner. Хранилище, игнорирующее актёра, прошло бы (C/`human-decision`-тесты покрывают).

**Минимальный фикс:** утверждать actor в `decisionRows(app,'work-acceptance')[0].document`/answer-поле.

### F11 — NIT: пустота `gate-result` для non-Git проверена только до approve

`tests/work-types-e2e.test.mjs:1280`: `deepEqual(artifactRows(app,'gate-result'), [])` стоит до `approveReview`; если бы интеграция non-Git начала писать gate-result после, тест бы не упал. `kinds` в конце не проверяет отсутствие `gate-result`.

**Минимальный фикс:** повторить проверку после `integrate`/`finalize` (или включить отрицание в финальный `kinds`).

### F12 — NIT: таблица отчёта обещает для `code` «review admitted with the passing set», E это не проверяет

`E-e2e-implementation.md:23`; `tests/work-types-e2e.test.mjs:1400-1421`. Code-сценарий утверждает 2 attempt-scoped `gate-result` с `verdict:'pass'`, `headSha === COMMIT_SHA` и ровно одну `review_claim`, но не читает evidence этой claim, чтобы показать, что admitted set — эти два verdict'а. Строгая admission доказывается отдельно в `tests/review-queue.test.mjs:560-592`; в таблице E-отчёта утверждение выглядит как свойство E-теста.

**Минимальный фикс:** либо прочитать `review_claim.evidence` в code-тесте и сверить gates с двумя verdict'ами, либо перенести это утверждение в ссылку на review-queue evidence.

## Что проверено и сочтено корректным

- **Реальная композиция.** `startScenario` поднимает `createMyWorkApplication` с настоящим SQLite под scratch `DSH_HOME`, production `attemptContext`, production publication/acceptance/finish-criteria (не инжектятся), реальными Node-gate-процессами для `code`, fake runtime/worktree/git по конвенции `stage4-gate`; `scheduler.kick` доводит до attempt/completed и queued review, `approveReview` идёт через `app.reviewPath.rule`. Модель не вызывается, live-profile не адресуется (`scratchDshHome` до импорта контроллера, `assertScratchHome` в каждом тесте).
- **Шесть типов.** У каждого: `attempt.work_type` = тип карточки; `completed`; у non-Git — ноль `gate-result` до approve; одна durable `review_claim`; для `document`/`manual` — реальный операторский артефакт с payload; публикация (кроме `code`/`none`); ровно один `work-acceptance` decision, `answered`, с `bindings.taskId/attemptId`; `integration_operation` `done` с plan-стратегией и NULL Git-колонками для non-Git; ровно один `integrating->done`; replay finalize не создаёт вторую публикацию/done-edge; fake-git call-log не меняется после approve для non-Git. `code` сохраняет `merge-no-ff`, не создаёт publication/work-acceptance, approval запрошен ровно один раз, replay не делает второй commit.
- **Refusal-половина:** pending acceptance — non-terminal (task `integrating`, revision не двигается, второй вопрос не создаётся); expired — `FINISH_CRITERIA_UNMET` с `humanAcceptance.observed==='expired'`, поздний ответ `GATE_EXPIRED`; forged actor — `CONTRACT_MISMATCH`, foreign workspace — `SECURITY_DENIED`, вопрос остаётся pending; missing evidence — `FINISH_CRITERIA_UNMET` с `missingEvidence:['worker-report']`, ledger open, task/revision не двигаются; wrong mode — `CAPABILITY_UNSUPPORTED`/`integration-mode-mismatch` без ledger/publication/decision/done. Все значения — из production-портов, не из фикстур.
- **review-queue relaxation.** План читается из durable `attempt.work_type` (`resolveWorkTypePlan`, NULL/absent ⇒ `code`); строгая `assertGatesSatisfied` вызывается только для `git-merge`; `git-merge`-ветка по диффу кода не изменена (тот же блок, тот же `REVIEW_GATES_MISSING`); non-Git admitted с `gates: []`; negative control — явный `code` и absent/NULL оба отказывают `TASK_CONFLICT`/`REVIEW_GATES_MISSING` и не пишут review; positive control — `code` с passing set admitted. Все пять non-Git планов admitted. Composed matrix доказывает, что wedge `review-launch` (`task → awaiting-review` до `requestReview`) для non-Git не срабатывает: `reviewPath` entry `requested`, ровно одна durable claim, review rule проходит.
- **Пины.** `tests/app-store.test.mjs` — 29 ключей/версий, точный tail; `tests/instance-migration.test.mjs` — `without` 25, `full.length - 25`, добавлены эффекты `work_type`/`artifact_publish`/`work-acceptance` CHECK/`artifact-publish` strategy + nullable Git; `tests/model-request.test.mjs` — `slice(-15)` с четырьмя именами; `tests/human-decision.test.mjs` — frozen-literal отделён от effective-CHECK, journal version = allocator; `scripts/smoke.mjs` — `+29`/tail из 29 имён (прочитан, не запускался). Все прогнанные пины зелёные; ослаблений не видно: числа и имена точные, negative assertions сохранены.
- **Числа отчёта.** 12/12, 8/8, 62/62 (пины), 62/62 (anchor batch), 10+4=14 — воспроизведены; fingerprints 11/11 совпали; HEAD не двигался; README не тронут; E не коммитил. Расхождение только в длительностях (26.1 s vs 21.4/22.4 s) — среда.
- **Качество теста.** Нет `skip`/`only`/`todo`; временные каталоги — под `.tmp`, удаляются в `after` после `app.stop()`; `assertScratchHome` положительный (внутри `.tmp`); модель не вызывается; ожидания — `waitFor` по предикату, не фиксированные sleep; коллекции в циклах непустые (все `requiredEvidence` шести типов непусты, `WORK_TYPES` ровно шесть); экспортированные константы не сравниваются сами с собой — матрица сверяется с `FINISH_CRITERIA`/`resolveWorkTypePlan`/`deliverableKindFor`.
- **Процесс.** E-файлы — ровно new test + `review-queue.ts` + `review-queue.test.mjs`; `review-queue.ts` содержит также B-заявленный successor-hunk (`:2696-2731`, B §D2), не выданный за E; README не изменён, план — untracked и в отчёте E заявлен нетронутым; коммитов/push нет (HEAD `b04d165`).

## Невоспроизводимые утверждения отчёта

1. `:136` — «scheduler-events remains red»: **не воспроизводится**, пин зелёный (14/14 в паре с integration-ledger). См. F4.
2. `:38`, `:144` — wrong-mode «no Git call»: тест **не** снимает `pieces.git.calls`; утверждение верно по коду, но не доказано тестом. См. F2.
3. `:37`, `:127` — «the seeded durable state is what a crash leaves»: **не воспроизводится** буквально (NULL `evidence`/`verdict`, NULL `graph_revision`). См. F3.
4. `:26-27`, `:125` — «integration reuses it»: **не доказано** assertions; одна операторская строка неотличима от пропуска публикации. См. F1.
5. `:65`/`:68` — 21 440 / 22 373 ms: у меня 26 118 ms; счёт 12/12 совпал. Длительность — среда, не поведение.
6. `:49` — controller lib mtime `03:45:38`: к моменту моих прогонов дерево уже пересобиралось (03:37/03:45/03:58); time-specific утверждение сейчас не перепроверяемо, но тесты на пересобранном lib зелёные.
7. `:73` — батчи D (`43/43`, `24/24`, …): не мои и не E; не проверял.
8. `:5`/`:147` — «anchor suites 62/62»: воспроизведено со второй попытки; первый прогон упал на import (`missing build output: packages/worktree-adapter/lib/index.js`) из-за параллельной пересборки — это окружение, не дефект отчёта.

## Что осталось непроверенным

- Полный `node … check`, build, `scripts/smoke.mjs` (нужен полный build/CLI), GUI/HTTP/live-profile сценарии.
- C/D-наборы (`artifact-publish`, `work-acceptance`, `integration-nongit`, `work-finish`, `integration-gate-continuation`) — не запускал; их покрытие используется только как ссылка в F1, не как проверенный факт.
- Continuation tick / non-Git resume: отчёт сам говорит, что это D-уровень; composed E этого не доказывает.
- No-worktree/no-session execution, non-diff review path — заявленные remainder'ы, не проверял.
- Review-reject successor для non-Git в composed app — не покрыт E; unit-тест B (`review-reject-continuation.test.mjs`) существует, но composed-путь не проверял.
- Реальный merge-commit в `code`-сценарии: `gitFixture.land` (`tests/work-types-e2e.test.mjs:562-568`) — no-op, возвращающий текущий head; `integrated.commitSha` может совпадать с `BASE_SHA`, тест проверяет только non-null (`:1426,1433-1434`). Это конвенция `stage4-gate` (`tests/stage4-gate.test.mjs:604-617`), не E-дефект, но реальный land/commit-эффект здесь не проверен.
- Мутационное тестирование исходников не запускал (read-only); выводы F1/F2/F5 сделаны чтением assertions/кода, не мутацией.
- Immutability/version CAS `artifact_publish`, lease/epoch/deadline `work-acceptance`, actor answer — это C-тесты; здесь не проверял.
- Точную причину первого падения anchor batch (какой именно агент пересобирал) не устанавливал; зафиксирован факт `missing build output`.

## Summary (≤600 слов)

Срез E в целом честный и рабочий. Матрица реально поднимает production-композицию: `createMyWorkApplication`, настоящий SQLite под `.tmp`-home, production evidence store, publication/acceptance/finish-criteria без инъекций; worker идёт от `scheduler.kick` до completed, review — через `app.reviewPath.rule`, интеграция/финализация — через `app.integration`, ответ — через `app.humanDecisions`, публикация — через `app.publishEvidence`. Модель не вызывается, live-profile не адресуется, временные каталоги удаляются. Все 12 тестов зелёные (26.1 s), счёт совпадает с отчётом.

Пять non-Git типов доходят до `done` с реальными артефактами, answered `work-acceptance` (bindings task/attempt), ledger `done` и plan-стратегией, без Git-эффекта; `code` сохраняет merge-путь, approval и отсутствие publication/acceptance. Refusal-тесты (pending, expired, forged/foreign, missing evidence, wrong mode) дают ожидаемые typed-коды и не двигают задачу; missing-evidence идёт через production finish-criteria, acceptance отвечен операторской командой.

Relaxation в `review-queue.ts` корректна: план читается из durable `attempt.work_type`, NULL/absent ⇒ code strict; `git-merge`-ветка не изменена; negative control ловит code без gates, positive — code с passing set; non-Git admitted с `gates: []`; composed matrix доказывает queue claim и снимает wedge B-review F1 для non-Git. В файле есть и B-заявленный successor-hunk — не E, это отражено в B §D2.

Пины обновлены структурно, не ослаблены: app-store 29/29, instance-migration 25 + эффекты, model-request slice(-15), human-decision frozen vs effective, smoke +29/tail (прочитан). Все прогнанные — зелёные: 10/10 app-store+instance, 52/52 model-request, 18/18 human-decision, 62/62 anchor batch, 14/14 scheduler+ledger. Числа отчёта воспроизводимы, кроме длительностей и одного устаревшего bullet'а.

Главная находка — **MAJOR F1**: для `document`/`manual` матрица проверяет только операторскую строку `artifact_publish`; вызов `publishDeliverable` интегратором не наблюдается, поэтому «интегратор переиспользовал публикацию» и «интегратор пропустил публикацию» неотличимы. Если регрессия уберёт публикацию для `manual-receipt`/`document`, suite останется зелёным (операторская строка + evidence + acceptance закрывают criteria). Production-поведение, вероятно, корректно и покрыто `integration-nongit`/C-тестами, но E-матрица этого не доказывает; минимальный фикс — spy на production publication port (или на `artifacts.get` deliverable-kind) с утверждением вызова.

Остальное — MINOR/NIT: wrong-mode не проверяет Git call-log (F2); «crash state» seed содержит NULL evidence/verdict/graph_revision (F3); §6 отчёта противоречит §2/§3 про scheduler-events (F4); replay review-queue не утверждает `gates: []` (F5); нет stale-approval refusal, названного планом (F6); E2-пин human-decision не назван в отчёте (F7); плюс NIT по количеству ledger-строк, `content_hash` document/manual, actor ответа и поздним gate-result.

Никаких production-дефектов в правках E не найдено; вердикт — **PASS WITH FINDINGS**, без acceptance и без PASS для карточки. Приёмка принадлежит владельцу.
