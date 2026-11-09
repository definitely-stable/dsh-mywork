# Slice B review — durable work-type plan, launch/worker/`resumeWaiting` (T09 full)

**Вердикт: PASS WITH FINDINGS.** Механика среза подтверждена по исходникам и воспроизведённому focused-набору
(144/144): план пишется тем же `INSERT`, читается с попытки, absent/NULL ⇒ `code`; решение о плане стоит до
claim/prepare/Git; worker сверяет durable-план с admission до session и не settle'ит; workspace-gates идут только
для `git-merge`; `resumeWaiting` ревалидируется до `resumeFromHuman` и до worker; successor R-81 наследует план.
Один MAJOR относится к **замороженному снимку B**: worker перестал писать `gate-result` для non-Git, но
`review-queue.requestReview` по-прежнему требует непустой passing-gate-set, поэтому non-Git попытку нельзя
отправить на review, а задача остаётся в `awaiting-review`. В живой рабочей копии это уже исправлено
незакоммиченным расширением slice E (после моего freeze, см. «Baseline и дрейф»), в отчёте B этого handoff нет.

## Baseline и дрейф (зафиксировано до чтения исходников)

- Заморозка: `.tmp/reviews/B.patch` + `.tmp/reviews/B-files.txt`, HEAD `67f1c23`. Все 16 файлов среза сверены
  `git hash-object` с §4.4 отчёта B: **15 MATCH**, один **DRIFT** —
  `packages/execution/src/review-queue.ts` = `76cfa16…` против замороженного `c6bc228…`.
- Дрейф появился в 02:17 (mtime), уже после patch-снимка (02:06) и отчёта B (01:59). Содержимое — незакоммиченное
  расширение slice E («plan 28 §E1; Lead-approved slice-E scope extension»): plan-scoped gate admission в
  `requestReview` + новый тест в `tests/review-queue.test.mjs`. Это **не** часть патча B и в отчёте B не заявлено.
- Поэтому B-review ниже — по снимку `c6bc228`; живой файл я читал только для фиксации дрейфа. Остальные 15 файлов
  B на момент ревью побайтно совпадали со снимком.
- Сборка в 02:21 перезаписала `lib/` (включая E-правку). Мои focused-прогоны (02:13–02:16) шли на B-сборке
  (execution lib 02:01, controller 02:02); прогон admission-* (02:26) — на пересобранных lib, но `admission-routing.ts`
  в дрейф не входил и остался версией B.

## Проверенные команды

| # | Команда | exit | Наблюдение |
|---|---|---|---|
| 1 | `git rev-parse HEAD` | 0 | `67f1c23` — база не двигалась, коммитов среза нет |
| 2 | `git hash-object` по 16 файлам среза vs §4.4 отчёта | 0 | 15 MATCH; DRIFT только `review-queue.ts` (`76cfa16` vs `c6bc228`, E-правка 02:17) |
| 3 | `node scripts/run-tests.mjs <7 focused files>` | **0** | tests **144** / pass **144** / fail 0 / cancelled 0 / skipped 0, duration 9.58 s — совпадает с §3(3)/§4.1 отчёта |
| 4 | `node scripts/run-tests.mjs tests/{app-store,model-request,instance-migration,human-decision,work-type-plan,worker-restart,human-wait-composed,decision-delivery}.test.mjs` | **0** | tests **136** / pass **136** / fail 0 — четыре cross-slice pin-набора сегодня зелёные (то есть ещё не флипнуты), как и пишет D10 |
| 5 | `node scripts/run-tests.mjs <70-file wide set>` (две попытки) | **1** | обе прерваны окружением на import-стадии: `missing build output: packages/beads-adapter/lib/index.js`, затем `packages/memory-native/lib/index.js` — параллельный агент чистил `lib/` во время прогона; полного счёта нет, других причин падений в выводе не было |
| 6 | `node scripts/run-tests.mjs tests/admission-*.test.mjs` (5 файлов, после rebuild 02:21) | **0** | tests **49** / pass **49** / fail 0 |
| 7 | `git diff --stat`/`--numstat` по 14 tracked-файлам среза | 0 | 13 файлов +1389/−168 плюс 10-строчный hunk B в `review-queue.ts` = **+1399/−168**; отчёт §4.4 говорит +1398/−167 (расхождение ±1 строка, §«Невоспроизводимые») |
| 8 | `git diff` по `admission-routing`, `review-queue`, `attempt-launch`, `worker`, `human-wait`, `store`, `service`, `work-finish` | 0 | правки ровно те, что заявлены; `review-queue` в живой копии дополнительно содержит E-фикс |

Окружение: pinned Node **v24.22.1**, `TEMP`/`TMP` = `C:\Users\Dmitry\AppData\Local\Temp`, `npm_execpath` на pnpm-shim.
Build/typecheck/мутации я **не запускал** (review mode, общая рабочая копия); фокусные прогоны — без build, как разрешено.

## Findings

### F1 — MAJOR (снимок): non-Git review требует gate-result, которого worker больше не пишет

`packages/execution/src/worker.ts:1514` (снимок) пропускает workspace-gates для всех планов, кроме `git-merge`
(это прямо предписано §B3 плана). Но `packages/execution/src/review-queue.ts:2147` (снимок) вызывает
`assertGatesSatisfied(attempt.id, reviewed.headSha, readGateResults(...))` без plan-условия, а
`packages/execution/src/gates-admission.ts:311` возвращает `ok` только при `admitted.length > 0`: пустой набор —
`TASK_CONFLICT`/`REVIEW_GATES_MISSING`. Что пустой набор действительно отказывает, уже доказывает существующий
`tests/worker-flow.test.mjs:849-859`; что non-Git прогон не оставляет ни одного `gate-result`, — новый
`tests/worker-flow.test.mjs:866-891`.

Следствие: завершённая non-Git попытка не может получить review. Хуже: `review-launch.afterSettle` сначала
переводит задачу `executing → awaiting-review` (`packages/controller/src/review-launch.ts:797`), и только потом
зовёт `requestReview` (`:802`); отказ квитирования оставляет задачу в `awaiting-review` без строки review — ровно
тот «stranded» случай, от которого предупреждает шапка модуля (`:14-18`). Это ломает §D1 (review-approved
сохраняется для research/analysis и как инвариант для остальных) и §E1 (матрица worker → review approved), то есть
пять из шести типов не достигают `done`. В отчёте B §6/D10 (строка 175) этот handoff не назван — перечислены только
wiring миграции и composed E2E.

Дрейф: живой `review-queue.ts` (`76cfa16`, 02:17) уже содержит минимальный правильный фикс — читает durable
`attempt.workType`, оставляет строгую проверку только для `git-merge`, для non-Git отдаёт `gates: []`, плюс тест
с negative control (`tests/review-queue.test.mjs`, добавлен slice E). Это вне патча B; B-review оценивает снимок,
где дефект есть.

**Минимальный фикс для снимка:** тот же plan-scoped branch в `requestReview` (durable-план через `readAttempt`;
`code`/absent остаётся строгим) — либо, если фикс закрепляется за E, добавить этот пункт в D10 и в
reviewer targets, а не только «composed non-Git E2E зависит от wiring D».

### F2 — MINOR: правка admission-routing (D1), делающая composed-план durable, не покрыта тестом

`packages/controller/src/admission-routing.ts:348-353` (`workTypeOf`), `:561` (чтение) и `:602` (spread в
`ClaimCommand`) — единственное место, где composed-путь кладёт план в §9 claim. Ни один
`tests/admission-*.test.mjs` не упоминает `workType` (grep пуст), а composed F1-регрессия
(`tests/work-finish.test.mjs:1355-1387`) делает claim при **отсутствующем** типе и флипает на `research` уже после
claim, поэтому она зелёная и с `const workType = undefined`. Мутация, выкидывающая spread, не покраснеет ни в
focused 144, ни в admission 49. Заявление отчёта «all admission-* suites are green» верно, но не является
доказательством нового поведения.

**Минимальный фикс:** unit-тест в `tests/admission-routing.test.mjs` с fake `claimPath`, перехватывающим
`ClaimCommand`: readable `research` доходит, absent — отсутствует. Он не зависит от wiring миграции в `app.ts`
(поэтому доступен уже сейчас) и закрывает главный handoff D1 до E2E слайса E.

### F3 — MINOR: CHECK новой миграции выводится из мутабельного `WORK_TYPES`, то есть «frozen» миграция не frozen

`packages/execution/src/attempt-work-type.ts:46-54`: `ATTEMPT_WORK_TYPE_CHECK` строится из `WORK_TYPES` на загрузке
модуля. Докблок (`:49-53`) обещает: «a vocabulary the contract appends becomes a value the database refuses until a
new migration widens this CHECK». Для **fresh** БД это неверно: после append DDL этого же (уже выпущенного) version
установит расширенный CHECK, тогда как upgraded БД останется на шести значениях, пока не выполнится widening-миграция;
при этом принятый в репозитории рецепт widening — `rebuildTable` + `replaceOnce(sql, <frozen literal>, …)` на
литерале (`packages/controller/src/human-decision-schema.ts:35` + `work-acceptance-gate-schema.ts:48,73`) — на fresh
БД с уже расширенным CHECK не найдёт старый литерал и упадёт. Версия ещё не выделена (её выделяет D), поэтому
заморозить литерал сейчас дёшево.

**Минимальный фикс:** заморозить шестизначный литерал в миграции; при append добавлять отдельную widening-миграцию
(как C сделал для `HUMAN_GATE_CHECK`), а не пересчитывать DDL.

### F4 — MINOR: комментарий placement-пина ссылается на мутацию, которой в отчёте нет

`tests/claim-saga.test.mjs:1512-1513`: «the mutation that flips this deployment's runnable executions is exercised in
the slice-B evidence report». Отчёт B §5 **D6** (строка 167) утверждает обратное: такая мутация **не** включена.
Одно из двух неверно; это подрывает доверие к evidence-строке, хотя сам пин честно назван «placement pin» и
проверяет порядок по тексту исходника (refusal до `attemptAndComplete`, то есть до base pin/prepare). Вторую
половину требования («до §9 step 1») пин не проверяет — её я подтвердил чтением `service.ts:1208-1209` (refusal до
`insertIntent`), но это не пин.

**Минимальный фикс:** исправить комментарий (сказать «не включена, D6») или добавить названную мутацию.

### F5 — NIT: precheck-отказ «unreadable» потерял идентичность задачи

`packages/controller/src/attempt-launch.ts:1626-1637`: `workTypeClaimRefusal` теперь возвращает
`workTypePlanMismatch(undefined, undefined, undefined, problem)`, у которого `details` — две `undefined`-стороны, а
сообщение больше не называет `task.id`; прежняя форма несла `details.taskId` и `details.workTypeProblem`.
Launch-запись всё равно содержит `taskId`, поэтому это только диагностика, но именно она нужна оператору при
«испорченной» карточке.

**Минимальный фикс:** добавить `taskId: task.id` в `details` (и/или task-скоуп в сообщение), не меняя код/ reason.

### F6 — NIT: арифметика handoff'а в отчёте B

Отчёт B (строка 175) говорит «when slice D wires the **three** new migrations into `app.ts` (D3 in plan 28)», а §D3
плана перечисляет **четыре**: `attempt-work-type`, `work-acceptance-gate`, `artifact-publish`,
`integration-work-types`. Это не влияет на код, но именно на этой арифметике строятся pin-ожидания D/E.

## Что проверено и сочтено корректным

1. **Durable plan.** `attempt.work_type` пишется тем же `INSERT`, что минтит попытку: `store.ts:388-440`
   (условный pre-T09 statement при absent, plan-ветка с `assertAttemptWorkTypeSchema`), запись поля в
   `service.ts:798-804` и вызов `createAttempt` из `service.ts:940`; читается обратно `store.ts:134-141` (NULL/absent ⇒ отсутствие поля ⇒ `code`), включая
   `attemptsForTasks`/`listLiveAttempts` (тесты `attempt-work-type.test.mjs:254-280`). Пути, минтирующие attempt,
   проверены все: claim/recover (`service.ts:887-891`, `:1744-1758`), successor R-81 (`review-queue.ts:2681,2705`),
   composed-claim из routing (`admission-routing.ts:561,602`). Ни один не подставляет `code` молча при читаемом
   другом типе: на fresh-пути план берётся из наблюдения launch, на adopted-пути — из durable-строки, а расхождение
   ловит worker (п.3). `requireClaim` отвергает malformed `workType` как `invalid-input` до записи
   (`service.ts:423-428`).
2. **Место решения.** В `claim` отказ `workTypePlanRefusal(command.workType)` стоит до первого write и до
   `attemptAndComplete` (`service.ts:1208-1209`), а `git.resolveHead`/`worktrees.prepare` — внутри
   `attemptAndComplete` (`:906`, `:1039`), поэтому отказ эффект-фри. В `recover` unreadable/unrunnable проверяются
   до `attemptAndComplete` (`service.ts:1744-1758`); поведенческий тест `claim-saga.test.mjs:1566-1588` доказывает
   «no attempt» для unreadable. `precheck` отказывает до claim (composed malformed-тест
   `work-finish.test.mjs:1389-1409`: 0 intent/attempt/worktree/prepare/session/transition). Ветка «unrunnable plan»
   сегодня недостижима (все шесть — `isolated-session`) и это честно названо source-пином
   (`claim-saga.test.mjs:1505-1539`), а не поведенческим тестом; D6 отчёта это признаёт (но см. F4).
3. **Worker cross-check.** Сверка `workTypePlanMismatch(attempt.workType, undefined, admission.workType, undefined)`
   стоит после claim и до `prepareWorktree`/session (`worker.ts:1880-1891`); отказ — `CAPABILITY_UNSUPPORTED` с
   `details.reason`, без settle; тест `work-finish.test.mjs:545-582` проверяет 0 checkout/0 session/0 report,
   `state=leased`, `settled_at NULL`, отсутствие transition. Гонка «метадата ушла между routing-чтением и
   launch-чтением» воспроизведена composed-тестом (`work-finish.test.mjs:1355-1387`): 1 intent, 1 attempt,
   1 worktree, 0 session, task только `assigned`. Остаточное окно «метадата ушла после launch-чтения» не
   детектируется — durable-план и есть авторитет; это соответствует плану. Оставленная live-попытка для reaper
   названа (D9, §6) и видна оператору как `failed`-запись launch (`attempt-launch.ts:799-805`), а не проглочена.
4. **Gates.** `gateVerdictsFor` (`worker.ts:1506-1518`) запускает gates только для `git-merge` плана; `code`-
   контроль в `worker-flow.test.mjs:893-902` доказывает, что skip — решение плана, а не отсутствие композиции;
   report-worker читает план из durable-строки (`worker.ts:904-915`). Head pin и evidence upload от gates не
   зависят (`finishRun` читает head до gates, upload — в `settle`). **Но** downstream-потребитель — review admission
   — gate всё ещё требует: F1. Других таких потребителей не нашёл.
5. **`resumeWaiting`.** Primary: `human-wait.ts:498-518` вызывает `launch.revalidateWorkType(attempt.id)` после
   чистых guard'ов и **до** `waits.resumeFromHuman` (`:520`); тест `human-wait-lifecycle.test.mjs:620-643`
   доказывает attempt остаётся `waiting-human`, revision не растёт, wait `open`, `resumeFromHuman` не вызван.
   Delivery-`unknown` идёт существующим путём `decision-delivery.ts:1302-1315` (`!resumed.ok` → `unknownRow`,
   `decision-delivery-unknown`); нового attention reason нет (контракты attention B не трогал). Defense:
   `attempt-launch.ts:1442-1444` вызывает тот же helper (`:642-678`) до `worker()`, до wait-проверок и до
   no-worktree (`:1470-1477`); тест `attempt-launch.test.mjs:562-619` проверяет «worker не разрешён», mismatch
   важнее `no-worktree`, positive control доходит до worker-разрешения. Конкурентный ответ/tick не обходит порядок:
   `resumeFromHuman` фехтует `revision`/`fence`/`epoch`/`open` (`wait-store.ts:597-651`), а примитив
   `attemptResumeRefusal` требует `waiting-human`. Один helper — `revalidateWorkTypeAgainstTask`; read-only
   подтверждено тестом (нет записи, один `graph.get`).
6. **R-81.** Successor наследует durable `reviewedAttempt.workType` из `stored.attemptId` той же задачи; absent
   остаётся absent (`review-queue.ts:2681,2705`); тест `review-reject-continuation.test.mjs:671-703` проверяет
   оба случая, mutation M4 в отчёте заявлена на этот тест (не воспроизводил).
7. **Схема/совместимость.** Миграция аддитивна и nullable, CHECK закрыт, старый DDL не переписан; fresh/upgrade,
   сохранение строк, CHECK на седьмое значение, journal-tail и colliding version — тесты
   `attempt-work-type.test.mjs:125-340` (воспроизведены в focused 144). Условный INSERT сохраняет pre-T09 БД
   читаемыми; plan-write в БД без миграции — типизированный `schema-missing` с именем фабрики
   (`attempt-work-type.ts:100-113`, тест `:282-302`), не «already leased». Оговорка о forward-риске CHECK — F3.
8. **Качество тестов.** Вакуумных утверждений в новых наборах не нашёл: списки проверяются на непустоту и
   `deepEqual` с ожидаемым (все шесть типов, оба состояния absent/NULL), negative controls реальные (code-gates,
   mismatch, no-worktree, ADAPTER_UNAVAILABLE), composed-тест проверяет именно окно гонки. Ослаблений существующих
   утверждений в `work-finish` не видно: diff меняет ровно четыре заявленных пина (+ additive-проверки) и не
   удаляет load-bearing поведения; единственная потеря — прямые проверки deprecated `runnableWorkTypeRefusal`,
   чья семантика теперь покрыта `isRunnableWorkType` (и это осознанный bridge для integrator D). Пробелы:
   routing-правка (F2) и ложная ссылка на мутацию (F4). Мутации M1–M4 правдоподобны по описанию, но не
   воспроизводились (см. ниже).
9. **Scope/process.** Патч содержит только 14 tracked-файлов среза + два новых (`attempt-work-type.ts`,
   `attempt-work-type.test.mjs`); `admission-routing.ts` — ровно helper + вызов + spread, `review-queue.ts` (B-хунк)
   — 10 строк наследования, оба заявлены и одобрены Lead (по отчёту). `app.ts`, `integrator.ts`,
   `controller/integration.ts`, `controller/index.ts`, smoke/pin-файлы, README/план и task board срезом B не
   правились; HEAD не двигался, коммитов/пушей нет. Единственная живая правка в файле среза — E-расширение после
   freeze (см. выше).

## Невоспроизводимые утверждения отчёта

- §1 B2/B3 `build` exit 0 и B4 `typecheck` exit 0 — **не запускал** (review mode, «no build»); принимаю как
  заявленные, не как проверенные.
- §3(4)/§4.2 wide 748/748 — **не воспроизведено**: два прогона 70-файлового набора прерваны `missing build output`
  (`beads-adapter`, затем `memory-native`), потому что параллельный агент пересобирал `lib/`; это environment
  failure, не code failure. Focused 144/144 воспроизведён точно.
- §4.3 мутации M1–M4 (red-then-restored) — не воспроизводил: это потребовало бы мутировать общие built-файлы в
  живой рабочей копии; in-memory SHA-восстановление правдоподобно, но не проверено.
- §4.4 «+1398/−167» — мой пересчёт по тому же base: +1399/−168 (13 файлов +1389/−168 плюс 10-строчный hunk B в
  `review-queue`); расхождение в одну строку, на поведение не влияет, но точное число отчёта не сошлось.
- §5 D6 vs `tests/claim-saga.test.mjs:1512-1513` — взаимоисключающие утверждения о mutation; см. F4.
- «all admission-* suites are green» — я получил 49/49, но ни один admission-тест не проверяет новую передачу
  `workType` (F2), поэтому «green» не подтверждает заявленное поведение.
- §4.3 «The final focused run … was executed **after** all four restores» — проверить нельзя без воспроизведения
  мутаций; сами 144/144 на текущем B-снимке совпадают.

## Что осталось непроверенным

- Полный `node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs check` (fail/cancelled/skipped 0,
  source fingerprint) — за Lead'ом; я его не запускал.
- Composed non-Git E2E (слайс E): до wiring миграции в `app.ts` (D10) composed-claim readable non-code типа падает
  `schema-missing`, поэтому end-to-end non-Git `done` не проверяем в этом срезе.
- Слайсы A/C/D (включая живой E-фикс `review-queue`) — вне мандата; F1 сформулирован по снимку B, живой фикс я
  только прочитал.
- Поведение delivery → `unknown` при plan-refusal не имеет отдельного теста в наборе B; я подтвердил его по
  исходнику (`decision-delivery.ts:1302-1315`), но не прогоном delivery-сценария.
- Мутации и wide-набор — из-за занятой общей рабочей копии (см. выше).
