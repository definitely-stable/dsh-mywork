# Stage 5 T08 (B-37) — implementation evidence: resolve-attention, stop-and-cancel, yield/delivery, resume-integration

Дата: 2026-11-05/06, Asia/Yekaterinburg. База: HEAD `9db5f9a` (ветка
`stage5/board-surface`), рабочее дерево **некоммичено** (коммиты не заказаны;
этой сессией не создавались). План: `.work/plan-v0.3/24-STAGE5-CONTINUATION-2026-11-02.md`
§T08:400-414, §7.4:243-256, §10:576-609, §11:611-665. Дизайн-корпус (не
коммитится, переживёт только как scratch): `.tmp/t08-design/{MASTER,AF,BC,DE}-design.md`;
MASTER §1 фиксирует 49 решений, §2 — инвентарь контрактов, §3 — владение
файлами, §4 — волны W0…W6, §5 — матрицу приёмки. Этот отчёт фиксирует, что
сделано, чем проверено и что осталось; gate — в `stage5-t08-gate-2026-11-06.md`.

## Место в плане

T08 — «B-37: resolve-attention, stop-and-cancel и доставка ответа»; зависимости
T02/T03/T05. Покрывает `:406` (действия/доказательства на каждую причину
внимания), `:407` (stop → подтверждённый owner.stop → settlement), `:408`
(легальные пути отмены по origin-состояниям), `:409` (граница integrating: без
rollback, finalize/already-completed/manifest), `:410` (evidence-bound
`resume-integration`), `:411` (durable waiting-human, освобождение capacity,
renewal, expiry), `:412` (доставка ответа: outbox, steer/queue, ack≠completion,
lost-ack reconcile, unknown вместо blind resend, dead session), `:413`
(API/UI: capability от сервера, reason/unknown/focus). Решения владельца
(i) capacity-port для waiting-human доставок не реализуется в этой карточке
(см. Limits), (ii) delivery D3 — design-sanctioned defer, (iii) new mutation
evidence per slice below.

## Что реализовано по срезам

### A1/A2/F — attention: каталог решений, команда, факты доски, HTTP

- `contracts/src/attention.ts` (new): закрытые `AttentionAction`
  (`retry|abandon|fail → ready|cancelled|failed`), 8 токенов
  `AttentionEvidence` (server-read predicates, не assertions тела запроса),
  `ATTENTION_RESOLUTION_CATALOG` на все **14** причин (row 14
  `decision-delivery-unknown` — пустые actions, средство — stop), правила
  `noteRequired`, `ATTENTION_UNRECORDED_POLICY` (unrecorded ⇒ только abandon),
  `applyIntegrationOverlay`, capability/request/result/refusal типы, лимиты
  (note 500, id 128, facts 200).
- `core/src/attention.ts` (new): чистый `planAttentionResolution` в порядке
  Q-14 (shape → availability → replay → lease → task/workspace → facts → plan →
  epoch re-check → effects), `attentionCapability` (missing evidence honest),
  `attentionClosuresOf`, `ATTENTION_CATALOG_INVARIANTS` (module-load throw).
- `controller/src/attention-commands.ts` (new): application handler; эффекты
  строго `decision-cancel → review-cancel → graph transition → outcome tx`;
  replay-first (до epoch — Q-14), typed §42 refusals, repair-ветка §4.6;
  outcome artifact + `human.override` audit + outbox с deterministic
  `attention-resolved-<32hex>`; artifact несёт `decisionClosures`
  (cancelled/answered/expired/already-cancelled/moved, choice) — provenance
  честная после review-фикса.
- `controller/src/board-attention.ts` (new): три durable источника
  (integration ledger → latest claim с escalation → derived expired decision),
  precedence; `attentionFactsOf` **сам** применяет bound 200 через bounded
  `readMany` (review-фикс); read-throw не валит snapshot.
- `controller/src/attention-routes.ts` (new): `POST
  /api/mywork/v1/board/attention/resolve`; порядок метод → fence → media →
  size → JSON → operationId → closed shape → handler; 403/400/409/503; no-store.
- `core/src/board.ts`: `BoardTaskFacts.capabilities?`,
  `BoardProjectionInput.commands?`, capabilities внутри card body (двигают zone
  revision), `commands` в envelope fingerprint, snapshot spread; degraded
  projection не несёт ни того, ни другого.
- `controller/src/integration.ts` `operationForTask`,
  `human-decision-store.ts` `latestDecision`, `execution/review-queue.ts`
  `ReviewClaim.escalation` + `cancelReview` (BC-shape CAS, optional actor,
  `Result<ReviewClaim>`).
- Wiring: `app.ts` (`attention`, `attentionFacts`), `index.ts`
  (`attentionOf`/`commands` в board-read, route mount, yield probe только для
  worker runtime), `web-routes.ts` (`attention?` option + spread).

**F2 web**: `web/src/client/attention.ts` (store resolve/decisions; 45 s timeout,
capability-carried expectedRevision/controllerEpoch, typed refusal/unknown/
offline, focus-return); `view.ts` inspector controls рендерятся ТОЛЬКО из
`snapshot.commands` + `card.capabilities.resolveAttention`; confirmation-sheet
(note required где `noteRequired`), decision inbox (list/answer, reason для
`reasonRequired`, honest result), reasonSource (recorded/derived/unrecorded —
review-фикс не выдаёт derived за recorded на lease-less snapshot), waiting
badge (`data-mw-waiting="decision"`; лимит: не заявляет attempt state),
focus return card→`[data-mw-all]`, reduced motion, 9 новых `data-mw-*` анкоров
в closed set, 51 locale key en=ru (typed closed records), no invented stop.

### B — `task.stop-and-cancel`

- `contracts/src/operator.ts` (new): `TASK_STOP_AND_CANCEL`,
  `TaskStopAndCancelRequest/Result` (replayed), `AttemptStopState`
  (`confirmed|unknown|already-terminal`), `TaskStopOutcome`
  (`cancelled|already-terminal|pending-stop|already-completed`), reason ≤500;
  dead `refusal?` удалён review-фиксом.
- `execution/src/stop-schema.ts` (new, migration `task-stop-intent`):
  `task_stop_intent` STRICT, phase CHECK, partial unique open-per-task,
  `request_digest` replay; `stop-intent.ts` (new): store/фазы
  `requested→stopping→stopped→cancelled|escalated`, audit+outbox в тех же
  транзакциях, stored result.
- `core/src/attempt-stop.ts` (new): pure `confirmRunStop` (not-running +
  однозначный end выше floor + observedAt).
- `execution/src/integration-schema.ts`: терминальный `'cancelled'` + frozen
  old/new CHECK literals; `controller/src/integration-cancel-schema.ts` (new):
  rebuild-миграция `integration-cancelled`.
- `execution/src/service.ts`: `ClaimSagaDeps.stopIntents`; claim читает открытый
  stop-intent до §9 step 1 → `UNSCHEDULABLE/task-stopping`, без residue.
- `controller/src/task-stop.ts` (new, ~1k строк): R6 (cancel только при
  подтверждённой фазе `stopped`/проверенной liveness; abort-observation ≠ stop);
  per-origin пути (assigned/executing → ready → cancelled; awaiting-review/
  reviewing/approved → cancel + закрытие review CAS/gate; terminal →
  already-terminal без переписывания истории); owner.stop с отдельным cleanup
  signal, bounded timeout, polling confirmation; timeout/unknown → pending-stop,
  capacity/владение сохранены; integrating boundary: landed/gated → `finalize`
  (meta = **ledger operation id**, review-фикс) → already-completed, barrier
  (head===base) → ledger cancelled + needs-attention→cancelled, indeterminate →
  manifest artifact + needs-attention, ноль git-writes; detached settle через
  saga (settle-first-then-revoke для proved-dead, review-фикс); restart recovery
  продолжаёт moved-revision интент (BC §5.3, review-фикс).
- `controller/src/operator-commands.ts` (new): `stopAndCancel/available/
  reconcile`; single-flight с digest (разные тела под одним operationId →
  `OPERATION_ID_REUSED`); `app.operator` в composition; claim-saga wiring
  `stopIntents`; safety tick/activation/resumeAdmission reconcile.

### C — waiting-human yield lifecycle

- Contracts: `attempt-run.ts` (`AttemptRunYielded` + `isAttemptRunYielded`,
  `AttemptRunTurnBoundary`, async `AttemptRunYieldProbe.pendingForAttempt`,
  `AttemptRunPort.stop` + typed confirmation с отдельным cleanup signal),
  `attempt.ts` (`ATTEMPT_WAIT_SCHEMA/LEASE_MS`, `AttemptWaitState/Checkpoint/
  Record`), `scheduler.ts` (`SchedulerCapacityReservation.resource?`,
  `DEFAULT_RESERVATION_RESOURCE='model-active'`), `audit.ts`
  (`attempt.suspended`).
- `core/src/attempt-wait.ts` (new): `attemptYieldRefusal`/`attemptResumeRefusal`
  (11 дискриминантов); live = `running` **or** `leased` (реальный worker держит
  claim `leased` — баг, пойманый composed-тестом, review/delta record);
  `execution/src/wait-schema.ts` (new, migration `attempt-wait-record`):
  `attempt_wait` STRICT, CHECK open⇔closed_at, индексы state/lease/workspace;
  `wait-store.ts` (new): yield/resume/renew/adopt/close CAS по fence/epoch,
  `settled_at` никогда не пишется, второй yield после resume заменяет закрытую
  строку, audit `attempt.suspended` с реальным `from` (review-фикс), outbox
  `attempt.state.changed`; `execution/worker.ts`: `AttemptWaitReport`
  (yielded до `finishRun`, ничего не settle'ит; throwing wait store →
  `ADAPTER_UNAVAILABLE`, attempt жив; missing seam refuse, не settle);
  `reconcile.ts`: `renewWaitingAttempts` (adopt старого epoch/renew последней
  трети), reaper никогда не revoke'ит waiting-human; `controller/attempt-run.ts`:
  yield probe (completed/blocked + pending decision ⇒ yielded; probe throw ⇒
  state-unknown), `stop` с собственным cleanup AbortController, bounded 30 s,
  poll 250 ms; `attempt-launch.ts`: running map, `stop`, `resumeWaiting`
  (same session, без prompt), wait-branch; `human-wait.ts` (new):
  durable reconcile (renew/adopt; **crash-resumable** expiry scan по open waits +
  decision reader, settle→task-move→close-wait retry-safe, review-фикс;
  terminal attempt ⇒ wait closed cancelled), expiry chain wait timed-out → saga
  timed-out → task needs-attention reason `human-gate-deadline-exceeded`,
  `createWaitContinuation` (resumeFromHuman ПЕРЕД запуском observer),
  `createAttemptRunYieldProbe`.
- `app.ts`: worker composed WITH `waits`/`readDecision` (BLOCKER review fix),
  `waitStore`/`stopIntents` per composition, durable reservations из attempt
  rows (`app.ts reservations`, MASTER D-24: activeAttempt+poolSlot только;
  waiting-human заряжает activeAttempt и не pool slot) — review/сomposed fix;
  `app.humanWait` façade.

### D — decision-answer delivery/ack

- Contracts: `decision-delivery.ts` (new: 6 states + frozen lists, delivery read
  model, reason ≤500), `agent-runtime.ts` (`deliver`/`observe` REQUIRED),
  `events.ts` (`gate.delivery.requested` + payload).
- `controller/src/decision-delivery-schema.ts` (new, migration
  `decision-delivery`): PK delivery_key, UNIQUE(decision_id,revision), 3 CHECKs
  (amended: acknowledged→unknown сохраняет request_id), 3 indexes, STRICT;
  `decision-delivery-ids.ts` (`ddo-<32hex>`, `dsh-mywork-answer-<32hex>` —
  НЕ attempt identity), `decision-delivery-text.ts` (bounded continuation),
  `decision-delivery-store.ts` (claim lease CAS token; `recordAnswerDelivery`
  внутри answer tx только для `running|waiting-human`; owned outbox intent;
  ack/delivered/unknown/failed/defer; terminal attention record в той же tx),
  `decision-delivery.ts` (pass: recover intents → claim → decision/answer/
  binding/prompt-digest → checkpoint (adoption никогда не создаёт сессию и не
  prompt'ит) → scope → head re-read → epoch re-stamp → capacity/wait seams
  (defer, не fail) → always-reconcile Host identity перед retry (D1 fix) →
  one prompt per key → ack accepted/queued (steer/queue observed) →
  waiting-human: ack row, THEN `waiting-human→running`, THEN observer →
  completion probe `events()` turn/end выше `deliveredAfterSeq` (не
  `status().lastTurnEnd`) с 30-min horizon → `unknown` пишет attention artifact
  + `human.override`, task state не двигается; dead session ⇒ failed, ноль
  session.create; wait-not-resumed ⇒ release lease + `unknown` (D2 fix)),
  `decision-delivery-capacity.ts` (port; реализация отложена — D3 limit),
  `decision-delivery-routes.ts` (GET delivery read);
  `dsh-session.ts` deliver/observe (delivery mode observed at delivery;
  steer-unavailable typed; observe читает лог БЕЗ активации агента);
  adapter-sdk FakeAgentRuntime deliver/observe + 2 conformance checks;
  `human-decision-store.ts` `recordAnswerDelivery` в `recordRevision`.
- Wiring: `app.ts` `deliveryPass` + `waitContinuation` + `decisionDeliveries`
  surface + tick/activation; `index.ts` `agentRuntime` resolver из того же
  live runtime proxy; `web-routes.ts` delivery option+spread.

### E — resume-integration

- `core/src/task.ts`: edge `needs-attention → integrating` **только** с
  `command.recovery` evidence (`IntegrationRecovery`, `isIntegrationRecovery`,
  `resumeIntegrationTask`); board drops не могут назвать edge (REZONE_TARGETS
  неизменён); `ensureIntegrating` не ослаблен; `needs-attention→done` нет.
- `execution/src/integrator.ts`: `integrationResumeOperationId(prev, cmd)` →
  `resume-integrate-<32>`, `IntegrationResumeCommand/Reconciliation`,
  `Integrator.resumeIntegration`: replay/OPERATION_ID_REUSED guard, previous
  row must be needs-attention-settled, insert resume row в reconciled state
  (landed для A/B, landing для C), delegate to `resume()`; старый ряд не
  переоткрывается, git не трогается до ledger decision.
- `controller/src/integration-resume.ts` (new): двухфазная authority-команда
  replay → lease → previous record → exact base/head → state → task revision/
  epoch → journal A/B/C/D (A: target===landed ⇒ finalize-only **до** требования
  worktree — E1 fix; B: landedHeadSha null + target≠base + attempt head/diff
  совпадают + diffHash доказывает; C: target===base; D: STALE_REVISION
  target-head-moved; без Git ancestry/trailer — limit) → fresh approval
  (никогда settled verdict) → provenance artifact `integration-resume-<id>` +
  `human.override` audit (immutable, replay-stable) → graph transition с
  evidence в meta → встроенный `IntegrationComposition.resumeIntegration`;
  bounded entries/stats; refusals ничего не пишут.
- Wiring: `integration.ts` composition verb, `app.integrationResume`
  (`composed/resumeIntegration/entries/stats`).

### Каталоги и миграции (frozen)

Причины внимания: 11 → **14** (append: `review-failed`, `review-escalated`
[T05-D2b], `decision-delivery-unknown` [T08-D]); audit types 19 → 20
(`attempt.suspended`); events 25 → 26 (`gate.delivery.requested`). Новые
allocated-миграции в frozen порядке (после `review-run`):
`review-run-escalation` (24), `attempt-wait-record` (25), `task-stop-intent`
(26), `integration-cancelled` (27), `decision-delivery` (28) — независимо
проверено review-пробой: старый 24-migration DB апгрейдится, все старые
`name@version` сохранены, rebuild `integration-cancelled` заменяет ровно
старый literal, lost registry + `adoptedAllocations` воспроизводит все версии.

## Полный список изменённых файлов

Contracts: `attention.ts`(new), `operator.ts`(new), `decision-delivery.ts`(new),
`attempt-run.ts`, `attempt.ts`, `scheduler.ts`, `audit.ts`, `agent-runtime.ts`,
`events.ts`, `board.ts`, `index.ts`.
Core: `attention.ts`(new), `attempt-stop.ts`(new), `attempt-wait.ts`(new),
`task.ts`, `scheduler.ts`, `board.ts`, `index.ts`.
Execution: `wait-schema.ts`(new), `wait-store.ts`(new), `stop-schema.ts`(new),
`stop-intent.ts`(new), `worker.ts`, `reconcile.ts`, `service.ts`,
`integration-schema.ts`, `integrator.ts`, `review-queue.ts`, `index.ts`.
Controller: `attention-commands.ts`(new), `attention-routes.ts`(new),
`board-attention.ts`(new), `operator-commands.ts`(new), `task-stop.ts`(new),
`human-wait.ts`(new), `integration-cancel-schema.ts`(new),
`decision-delivery-{ids,text,schema,store,capacity,pass,routes}.ts`(new),
`integration-resume.ts`(new), `attempt-run.ts`, `attempt-launch.ts`,
`dsh-session.ts`, `integration.ts`, `human-decision-store.ts`,
`human-decision-commands.ts`, `board-read.ts`, `app.ts`, `index.ts`,
`web-routes.ts`.
Web: `client/attention.ts`(new), `client/view.ts`, `client/styles.ts`,
`client/locales.ts`, `client/index.ts`.
Adapter-sdk: `testing.ts`, `conformance.ts`. Tests: см. ниже. Плановые/
evidence-файлы: этот отчёт, gate-отчёт, `stage5-t05d2b-*`.

## Тесты и финальные прогоны (build #9 + точечные rebuild после mutation-окон)

| срез | suites | финальный результат |
|---|---|---|
| A1/A2/F/F2 | attention-catalog, board-attention-facts, attention-commands, attention-routes, attention-composed, board-snapshot, board-read, web-routes; web-attention/web-board/web-moves/web-motion/web-drag-scroll/ui-attributes | **163/163** + web **112/112** + attention-composed boot-case (real `createMyWorkApplication`) |
| B | operator-stop(19), claim-saga(35), task-stop-and-cancel(5 composed A–E), integration-ledger(4) | **63/63** |
| C | human-wait-composed(2), human-wait-lifecycle(8), attempt-waiting-human(14), attempt-launch(14), worker-restart(7), attempt-turn-end(14), attempt-run-port(25), scheduler(38) | **122/122** |
| D | decision-delivery(26), runtime-delivery(8), human-decision-commands(9), adapters(extension) | **60/60** |
| E | task-resume-integration(16), integration-resume(15), gates-admission(7) | **38/38** |
| T05-D2b | review-escalation(22), review-run(23), board(24); composed review-pipeline(3) | **69/69** + **3/3** |
| composed pipeline (T05-D2b) | worker→reviewer reject→successor→approve→human gate→1 land→done + failed-review + escalate arms + restart replay | **3/3** |

Все прогоны: `node scripts/run-tests.mjs`, `TEMP=TMP` вне репозитория
(`C:\Reposit\deepseek-harness\.tmp\...`), без `--test-isolation=none`. Полный
gate (`corepack pnpm run check`) — в `stage5-t08-gate-2026-11-06.md`.

## Независимые ревью и фиксы

Пять независимых reviewer-сессий (read-only; свои пробы; baseline HEAD
`9db5f9a`): T05-D2b — **PASS WITH FINDINGS**; T08 W1/W2 contracts/core/
migrations — **FAIL** (1 BLOCKER scheduler); T08-A/F/F2 — **PASS WITH FINDINGS**;
T08-B/C — **FAIL** (1 BLOCKER worker seam inert + 4 MAJOR); T08-D/E — **PASS
WITH FINDINGS** (2 MAJOR D, 1 MINOR E). Полные отчёты: `.tmp/*-review*/REVIEW.md`.

Фиксы (все verified владельцами на build #7/#8/#9 + мутациями):

| # | finding | fix | evidence |
|---|---|---|---|
| D2b-A1 | MAJOR: pre-claim terminal failure stranded a review | trusted pre-claim walk в `escalateUnresolvedReview` + sweep включает `queued` | `review-escalation` test, 69/69 |
| D2b-A2 | MINOR: `escalateUnresolvedReview` ignores expectedRevision | CAS STALE_REVISION до walk/task move | test |
| D2b-A3 | MINOR: item-4c overclaim | тест сужен до «carrier writes nothing; queue half durable and next leader completes» | test |
| D2b-A4 | MINOR: design note stale | addendum после ревью | doc |
| W1-B1 | BLOCKER: reservations charge llm/heavy phases | только activeAttempt+poolSlot; waiting-human активный attempt без pool | scheduler 38/38 |
| W1-B2..B5 | dead field / events comment / header / MASTER pins | удалено/переписано; MASTER = scratch | tree |
| A-C1 | P2: unbounded attention facts | bound 200 в production seam через readMany | tests + built-lib probe (250→200) |
| A-C2 | P3: decision closure misstated | `decisionClosures` в artifact (answered/expired/cancelled/moved) | 3 tests |
| A-C3 | P3: derived trigger labelled recorded | `provenanceOf` в view.ts; derived только для decision-deadline; иначе unrecorded | web 28/28 |
| A-C4 | P3: app-boot test re-derived wiring | тест сужен до non-vacuous surface | test |
| BC-D1 | BLOCKER: worker composed without waits seam ⇒ every yield refused | `waits`/`readDecision` в `createWorker`; composed yield test | human-wait-composed 2/2 |
| BC-D2 | MAJOR: scheduler (same as W1-B1) | — | — |
| BC-D3 | MAJOR: finalize with stop meta ⇒ integration never finalized | meta = ledger operation id; refused finalize → pending-stop + needs-attention, без cancel | real-integrator probe + refusal test |
| BC-D4 | MAJOR: expiry chain not resumable | durable recovery scan по open waits + decision reader; settle→move→close retry-safe | crash-recovery + refused-move tests |
| BC-D5 | MAJOR: moved-revision intent wedged admission | recovery продолжает (BC §5.3) | recovery test |
| BC-D6 | P2: session-gone/liveness + R6 hole | structured stop-owner failures; proved-dead только через liveness; settle-before-revoke | 4 tests; delta-verifier нашёл остаточный dead-end (restart+dead session) — fixed: placement SESSION_NOT_FOUND → honest `session-gone` + rebuilt-port regression (см. delta-раздел) |
| BC-D7 | P3: in-flight stopped-phase skip; single-flight body; event from-state | все три исправлены | composed E + payload test |
| BC-D8 | BLOCKER composed capacity: reservations in-memory | durable attempt-row reservations (D-24) | composed yield capacity assertion |
| DE-D1 | MAJOR: crash-after-accept resend without Host reconcile | always-observe перед deliver; unknown вместо blind resend | new 2-arm crash test RED→GREEN |
| DE-D2 | MAJOR: wait-not-resumed lease/ack leak | release lease + `unknown(wait-not-resumed)` | new test |
| DE-D3 | capacity port отсутствует | design-sanctioned LIMIT (D-25/R8): waiting-human delivery deferred | documented |
| DE-E1 | MINOR: case-A resume requires worktree | classify A до worktree; non-landed без worktree = journal-unreadable limit | 2 tests |
| DE-E5 | NIT: dead retryAt | удалён | typecheck |

**Delta-verification** (независимый verifier, verify-fixes по списку всех
находок; `.tmp/delta-verify/VERIFY.md`): 30 prescribed suites — **479/479**
зелёных; 5 lib-level kill-мутаций (live libs не тронуты, redirect-hook);
25/27 находок VERIFIED, **2 PARTIAL**:
1. **residual MAJOR в D6 (найден delta-verifier'ом, это его заслуга):** «detached
   run после restart + dead session» всё ещё не отменялся через
   `task.stop-and-cancel`: `attempt-run.place()` просит owner.resume, получает
   `invalid-ref → SESSION_NOT_FOUND`, и `stop()` возвращал failure до
   `owner.stop`, а engine записывал `stop-refused:SESSION_NOT_FOUND` и
   эскалировал до проверки liveness (probe
   `.tmp/delta-verify/probe-detached-stop.mjs`). Фикс: placement
   `SESSION_NOT_FOUND` в `stop()` отвечает honest `session-gone` (не общий
   failure), liveness-gate `provedDead` остаётся единственным основанием
   отмены; regression test на rebuilt port + engine-ветки. Пост-фикс
   delta-верификация — в gate-отчёте.
2. C5 PARTIAL (audit note, не дефект): harness `tests/lib/attention-fixtures.mjs`
   не записывает в шапке оговорку «exports ≠ freshness» (это test-harness мера
   против cross-agent build churn; для финального gate gate собственный build
   делает вопрос неактуальным); caveat зафиксирован в этом отчёте и в
   gate-отчёте.
Остальные замечания delta: N-2 (doc `DEFAULT_RESERVATION_RESOURCE`) — исправлен
в том же пост-фикс проходе; N-3 (две ветки без assertion: in-flight durable
`stopped`, `decisionClosures: moved`) — зафиксированы как остаточные NIT;
N-5 (этот отчёт до gate пред-объявлял delta) — исправлено этой правкой.

**Delta-2** (narrow, verify-fixes; `.tmp/delta2-verify/VERIFY.md`): вердикт
**FIXES VERIFIED**. Residual D6 закрыт на уровне production-порта: rebuilt port
после переоткрытия store отвечает `ok/unknown/session-gone` с записанным
session id, owner видит ровно `['resume']`; пять arm'ов (rebuilt port, нет
checkpoint, non-SESSION_NOT_FOUND refusal с session id в details, нечитаемый
store, blank id) доказывают, что guard ключуется на код ошибки, а не на наличие
id; `task-stop.ts` byte-identical к delta-1 (liveness-gate не ослаблен), 4 его
теста зелёные. Дословный doc-rewind N-2 подтверждён; `core/scheduler.ts`
byte-identical к baseline. No-regression: 5 suites 86/86. Новые находки delta-2
— только документационные NIT (висячая ссылка на ещё не созданный gate-отчёт и
устаревший счёт 121→122), оба исправлены в этом отчёте/закрываются gate-отчётом.

## Мутационные контроли (negative controls)

- **T05-D2b**: source-level driver (реальный SQLite, current TS через type
  stripping): 8a–8e + ack-filter M + F1 trusted-walk — все killed, restore
  byte-identical (`mutation-table.json`).
- **A1/A2/F**: reviewer-независимые мутации: closure order → RED; catalogue
  evidence row → RED; unstable artifact id → RED; contracts-bundle-only
  mutation невидима из-за inlining (gate caveat); authored table M1–M8.
- **B**: 5 source-мутаций (R6 guard, replay branch, review CAS, landed
  finalize, admission guard) — mutated build 63→50/13 fail, все designated
  строки сработали; fresh-backup restore SHA-identical, post-restore 63/63.
  Процессный инцидент: первый раунд использовал pre-fix backups и вернул
  `task-stop.ts` к pre-review состоянию; обнаружено первым же прогоном,
  восстановлено re-apply + свежие backups + hash-пиннинг; митигации записаны.
- **C**: 6 built-lib мутаций (renewal-off, reaper-skip, yield-before-settle,
  reservation-resource-ignored, suspension from-state, recovery-scan-removed) —
  все RED по named tests, restore SHA-identical, 121/121 после (и 122/122
  после delta-фикса N-1, добавившего rebuilt-port test).
- **D**: 7 DE §6.2 мутаций; M6/M7 initially survived → добавлены два
  strengthening-теста (`D-store-idempotency`, `D-lost-ack unreadable`), после
  чего все killed; final 60/60, source SHA = window baseline.
- **E**: 2 build-required мутации (recovery guard удалён; ensureIntegrating
  принимает needs-attention) — RED 35/38 (designated + cross-check), restore
  SHA-identical, rebuild core→execution→controller, **38/38** green.

## Acceptance mapping (план §T08 bullets / §10 rows)

- `:406` — 14-row catalogue + per-card capabilities; UI only server capability;
  unrecorded honesty. ✓ tests A + web.
- `:407` — stop closes this task's admission (claim gate), real owner.stop with
  its own cleanup signal, bounded timeout/polling, confirmed state required;
  timeout/unknown → pending-stop, capacity retained. ✓ B tests.
- `:408` — no direct executing→cancelled; per-origin paths; terminal replay;
  review/gate closure. ✓ B.
- `:409` — integrating boundary: finalize/already-completed when landed; barrier
  → ledger cancelled + needs-attention→cancelled; indeterminate → manifest +
  needs-attention + zero git writes; no auto rollback. ✓ B + composed.
- `:410` — resume-integration: evidence-bound edge, fresh approval, exact
  base/head/revision/epoch, journal matrix, missing-binding refusals write
  nothing, no needs-attention→done. ✓ E.
- `:411` — checkpoint → waiting-human, capacity applied (activeAttempt, no
  pool/llm/heavy), durable wait survives lease interval via renewal, reaper
  skip, expiry chain resumable, resume ordering (transition before observer),
  no automatic worker/reviewer on restart. ✓ C composed.
- `:412` — outbox stable delivery key, steer/queue observed at delivery,
  reacquire capacity + scope/lease/head checks, ack≠completion, adoption never
  prompts, exactly one logical continuation prompt, lost-ack reconcile,
  unreadable log ⇒ unknown (no blind resend), dead session failed. ✓ D (+ D3
  capacity defer for waiting-human branch).
- `:413` — HTTP envelope order/fence/limits/replay/refusals; UI reason/result/
  focus/unknown; closed locale/attribute sets. ✓ A/F + web.
- §10 rows: R5 (wait > lease) ✓ C; R6 (abort observation ≠ stop) ✓ B; R7
  (cancel vs merge → actual result) ✓ B; R8 (answer → delivery dedup) ✓ D.

## Ограничения и честные границы

- **Capacity port для waiting-human answer delivery не реализован** (D-25/R8):
  такие доставки defer'ятся (`capacity`/`wait-continuation-missing`), не
  fail'ятся; acceptance row 7 waiting-human branch = DEFERRED-BY-DESIGN.
- Web UI не содержит delivery-status и stop-кнопки: capability не публикует
  `task.stop-and-cancel` (не выдумываем); delivery read route есть, UI — T10.
- GitPort не имеет ancestry/log reader: case B journal — diff-hash-proven,
  trailer-only negative control не представим (case D = foreign commit с другим
  diff'ом); Git-effect stop — только reconcile+finalize/manifest, без revert.
- Attempt worktree retention (7 дней): non-landed resume без worktree =
  `journal-unreadable`; landed case A не требует worktree (E1 fix).
- P2 unknown-terminal (T05-D1) сохранён: нечитаемый end на bound session
  эскалируется, поздний вердикт той же сессии не принимается.
- `decision-delivery-unknown` card публикует пустые actions: средство —
  `task.stop-and-cancel`, затем retry; resolve-attention не предлагает dead
  action.
- T05-D2b `review-failed` не создаёт HumanDecision (нет §28 gate) — решение
  оператора через T08 `task.resolve-attention` над durable escalation.
- Q-18 discussion projection/read/steer остаётся унаследованным открытым
  требованием T08/T10 (в коротком T08 checklist не упомянут, но не отменён).
- Не запускались: live DSH/LLM, реальный браузер/AT, профиль, cutover,
  credentialed canary; нагрузочный/SSE gate — T11/T19. Мутационные/интеграционные
  тесты используют fake model sessions и реальные локальные адаптеры
  (SQLite/graph fake/git fake), как и все предыдущие срезы.
- Полный `pnpm run check` — отдельный gate-отчёт; acceptance — за владельцем.

## Статус

**READY_FOR_REVIEW** (implementation + 5 независимых ревью + фиксы + mutation
controls + delta-верификация + полный gate — PASS). Gate:
`corepack pnpm run check` exit **0**, **2350/2350 tests**, runtime/typecheck/
build/smoke/citations/ledgers PASS — см. [gate evidence](stage5-t08-gate-2026-11-06.md).
Acceptance принадлежит владельцу; рабочее дерево некоммичено (61 modified +
54 untracked), HEAD `9db5f9a` не двигался.
