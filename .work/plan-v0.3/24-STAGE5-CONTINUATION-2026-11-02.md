# Stage 5: план продолжения, доведения предыдущих этапов и оценки Harness²

> **For agentic workers:** выполнять по задачам с регрессионной проверкой и отдельным review; применимы `superpowers:executing-plans` или `superpowers:subagent-driven-development`. Этот документ — план, а не разрешение переключить рабочий DSH, повторить ранее ограниченный canary или автоматически применить оптимизированный harness.

**Goal:** получить воспроизводимо устанавливаемый MyWork с действительно скомпонованным execution → review → integration, доступной оператору доской, восстановлением после отказов и измеряемым улучшением качества.

**Architecture:** сохранить TypeScript/DSH, существующие порты, SQLite, lease/epoch, ClaimSaga, evidence/outbox и проекции. Достроить отсутствующие deployment bindings и пользовательские пути. Harness² сначала использовать вне основного runtime для контролируемых экспериментов; переносить только проверенные стратегии/skills через существующие механизмы ревизий и promotion.

**Tech Stack:** DSH `0.2.1-rc.5`, Cordis `4.0.5`, TypeScript `6.0.3`, pnpm `12.4.2`, tsdown `0.22.2`, `node:sqlite`, существующий React/client module-loader DSH, Beads через адаптер.

**Spec:** действующие решения D01–D20 и ADR-029…037; `01-MASTER-PLAN.md`, `22-STEPS-surface.md`, `23-STEPS-quality.md`, `02-PLATFORM-DELTA-0.2.1-rc.5.md`. Настоящий документ заменяет их устаревшие оценки текущей готовности и порядок оставшихся работ; исторические отчёты не переписываются.

**Дата анализа:** 2026-11-02, Asia/Yekaterinburg. **Срез практик:** опубликованное не позднее **2026-09-30**. Октябрьские/ноябрьские разработки отдельно отмечены. **Кодовая база:** MyWork `d7700a7ca278cc3eaba09bce18908e120e3d01eb`; DSH `b830ec950faba0a46dda564be3e2d854afed94f1`. **Harness²:** `6868817518876de8fd170c6a8354daca273b6191`, commit от 2026-11-02T02:17:27Z.

**Редакция после глубокого ревью:** 2, 2026-11-02. Исправлены скрытая цикличность приёмки, недостающие runtime consumers, lifecycle решений, семантика остановки и граница release/cutover. [Разбор и доказательства ревью](evidence/plan-review-2026-11-02/REVIEW.md). T01–T22 сохранены для traceability; чекбоксы ниже обозначают будущую реализацию, а не выполненные этой кампанией изменения.

## 1. Вывод и порядок действий

Проект уже содержит значительную часть правильной архитектуры: отдельные состояния task/attempt/review, идемпотентные операции, durable claim/review/worktree records, проверку ревизий, lease, доказательства, безопасную деградацию доски и инварианты. Переписывать эти механизмы на новый agent framework не следует. Основной разрыв — между проверенными библиотечными сценариями и полностью подключённым поставляемым deployment.

1. Исправить два воспроизведённых дефекта доски и исключить уязвимую SQLite из production-матрицы.
2. Закрыть входной compatibility gate rc.5; доставить frozen context в модель, подключить независимый reviewer, продолжение approve → integrate/finalize и guard/accounting каждого модельного запроса. Финальную GUI/LAN/миграционную приёмку проводить после реализации этих путей.
3. Реализовать durable HumanDecision и B-37: разрешение внимания, остановку и отмену, безопасное восстановление. Затем детали карточки и ссылки на сессии.
4. Замерить Beads и браузер, устранить подтверждённые узкие места; закончить bulk, доступность, миграцию легаси и оставшиеся представления.
5. Замкнуть долговечную память, finish criteria, диагностику, export/repair и выпуск operational v0.1.
6. После стабилизации базовой линии — offline/shadow эксперимент Harness². Сначала доказать пользу на своих задачах; затем переносить небольшие проверенные изменения. Не включать PPC на каждую production-задачу.

«До идеала» здесь означает измеримые свойства и закрытую приёмку, а не бесконечное увеличение числа агентов, слоёв и настроек. Остаточные ограничения публикуются явно.

## 1.1. Оперативный срез исполнения и принятый GUI — 2026-11-07

Этот раздел уточняет исторический анализ от 2026-11-02. Рабочая копия — `H:/Repo/DSH-MyWork`, ветка `stage5/board-surface`; независимый GUI-preview перенесён в неё по решению владельца от 2026-11-04. Это перенос GUI, а не переключение рабочего DSH-профиля или закрытие Stage5.

- **T09 — полный срез (план 28), 2026-11-09, база `67f1c23` (коммиты кампании).** [План 28](28-FULL-T09-2026-11-08.md) закрыл остаток T09 в объявленном объёме: пять non-Git integration paths (artifact-publish для research/analysis/document, manual-receipt для manual, none для non-git-ops), immutable/versioned `artifact_publish` ledger с CAS/replay, publish/manual-receipt runtime, `work-acceptance` HumanDecision с CHECK-миграцией (`rebuildTable`+`replaceOnce`), durable work-type plan на `attempt` и `resumeWaiting`-проверка, шесть headless E2E с реальными artifacts и human receipt. Каждый срез прошёл независимое read-only ревью, исправления владельцами и delta-верификацию. [Отчёт кампании, ревью, верификации и gate](evidence/t09-full-2026-11-08/REPORT.md). Явные границы: ADR028:403 no-worktree исполнение `non-git-ops` не реализовано (в этом deployment единственный runnable execution plan — isolated-session; run/review контракты path/diff-bound), non-diff review path, verification-name evaluator, expiry re-request acceptance, HTTP/CLI publish route (T17) и GUI published evidence остаются открытыми; полный T09 как ADR-конформанс и Stage5 не закрываются.
- **T05-C: заданный остаток реализован, 2026-11-07, база `e711e03` (рабочее дерево).** [Срез 27](27-T05-C-ACCOUNTING-LIFECYCLE-2026-11-07.md) добавил cache-aware charge, call lifecycle/wall time, FIFO provider concurrency и task/current-UTC-day scheduler projection из одной книги. Полный check — exit 0, **2515/2515**, independent final read-only review approved; source fingerprint **557/557**, изменений во время gate нет. [Evidence и ограничения](evidence/t05c-accounting-lifecycle-2026-11-07/REPORT.md). Legacy unknown может блокировать строгие ceilings; auxiliary compaction/title без собственной reservation/settlement отклоняются. T17 HTTP/CLI aggregation, planner/optimizer runtime, поставка/рабочий DSH и live-canary этим срезом не заявляются. T05 целиком и Stage5 не закрыты.
- **Предыдущий кодовый срез — хвосты T05-C и T09/T10 (2026-11-07), база `974009b`.** Принятая база — исправления глубокого ревью и S5-08, закоммиченные в `974009b` после независимого ревью (абзац ниже). [План хвостов](26-STAGE5-TAILS-2026-11-06.md) реализует три среза: **(A)** monetary accounting, doctor, provider-retry envelope и derived workspace-day projection в T05-C; **(B)** code-милстоун T09 — шесть типов ADR028 объявлены, `FinishCriteria`/`FINISH_CRITERIA_UNMET`, `done` требует проверенных критериев через обязательный порт, но исполняется только `code`; **(C)** T10 — батчевые authoritative facts с provenance, живые `SessionLink` из binding/liveness, guarded Host-навигация, детали единственного инспектора и bounded/workspace-scoped evidence route. Каждый срез прошёл независимое read-only ревью, исправления владельцем и delta-верификацию; [отчёт кампании, ревью, верификации и финальный gate](evidence/stage5-tails-2026-11-06/REPORT.md). T05 целиком и полный T09 (пять non-git paths, publish/manual-receipt runtime, `work-acceptance` HumanDecision + миграция) остаются открытыми; Stage5 не закрыт.
- **Исправления глубокого ревью и S5-08, 2026-11-06 (закоммичено `974009b`):** T05-D2b и T08 уже доставлены: [T05-D2b evidence](evidence/stage5-t05d2b-2026-11-05.md), [T08 implementation](evidence/stage5-t08-implementation-2026-11-06.md), [исторический T08 gate](evidence/stage5-t08-gate-2026-11-06.md). [План исправлений](25-STAGE5-REVIEW-FIXES-2026-11-06.md) закрыл lease fencing integration/recovery, adoption неопределённого reviewer в той же session и slow SSE close/resnapshot; SQL, escalation rotation/ack, stop/yield consumers и reservation fixes перепроверены по действующему коду. [Отчёт, ревью и gate](evidence/stage5-review-fixes-2026-11-06/REPORT.md). Срез принят владельцем 2026-11-07 и закоммичен как база следующей кампании.
- **T05 целиком не закрыт.** Хвосты T05-C закрыты срезом 2026-11-07: monetary accounting по rate-таблице с durable ценой каждого отчёта, doctor (`ModelRequestLedger.diagnostics()` через опубликованный control-plane сервис), provider-retry envelope и derived workspace-day projection, видимая `budgetVerdict`; cache charge semantics, wall time/provider concurrency и task-scope projection в candidate budget дополнены срезом 27; агрегация doctor остаётся T17. reviewer registration добавлена T05-D1 и больше не является общим отсутствующим seam. T05-D2a закрыл автоматический approve → integrate/finalize с durable human gate: composed acceptance проверяет approve → gate → answer → land → gates → done на fake model (доказательство начинается с approved review, вынесенного оператором); reject → successor покрыт `stage4-gate` с allow-all approval-портом. Одна композиция, включающая worker → reviewer model run → reject → successor → approve → human gate → done, остаётся acceptance T05-D2b/T10. Для T05-D2 остаются failed/escalated review → durable attention/human decision (T05-D2b), а delivery/yield и операторские stop/resolve-attention — T08. Session/evidence GUI-проводку T10 сверять с этой композицией.
- **Ранее выполненные срезы не повторять:** ориентироваться на [readiness matrix T01](evidence/readiness-matrix-2026-11-03.md), evidence T05-A, T06-A/B, T07-A/B и актуальный код. Библиотечная готовность не равна production wiring. Дальше — T17 aggregation и отдельный runtime для auxiliary calls, оставшиеся T10-recovery/evidence consumers по зависимостям §11; полный T09 в объявленном объёме доставлен срезом 28 (ADR028:403 no-worktree execution, non-diff review path, verification-name evaluator и expiry re-request остаются открытыми); GUI-изменение само по себе не закрывает эти задачи.
- **T07-C — operator decision binding, 2026-11-04:** существующий HumanDecision подключён к `application.humanDecisions` и аутентифицированным HTTP inbox/answer. Lease/head/CAS/replay, expiry и admission hold покрыты регрессиями; [отчёт и границы](evidence/stage5-t07c-operator-decisions-2026-11-04.md). Это предпосылка human gate T05-D2: producer/consumer интеграции, доставка ответа/yield T08, GUI/CLI и весь T05-D2 остаются открытыми.
- **T05-D2b — failed/escalated review → durable attention/human decision, 2026-11-05/06 (доставлено в `26df393`):** терминальный сбой прогона ревьюера больше не оседает в `reviewing`; он эскалируется доверенным pre-claim путём очереди (`reviewing|claimed|needs-evidence|queued → escalated`), задача → `needs-attention` с причиной `review-failed`; структурированный `escalate`-вердикт эскалируется с §28 gate и durable `HumanDecision` (`proceed|rework`, 24h, bindings head). Durable ack/ротация sweep (`review-run-escalation`) закрывает подтверждённый deep-review дефект starvation; ответ решения записывается T07-C, его delivery/consumption — T08. Composed acceptance T05-D2b: worker → reviewer model run → reject → successor → approve → integration human gate → answer → land → gates → done, плюс failed/escalate арм и restart-replay. Независимое ревью — PASS WITH FINDINGS (все закрыты: pre-claim wedge, revision CAS, honest 4c, design addendum), mutation controls killed. Остатки: `review-failed` не создаёт HumanDecision (решение — операторский T08 verb), deadline — константа 24h, GUI inbox — T08/T10. [T05-D2b evidence](evidence/stage5-t05d2b-2026-11-05.md).
- **T08 (B-37) — resolve-attention, stop-and-cancel, waiting-human/yield, delivery, resume-integration, 2026-11-05/06 (доставлено в `26df393`):** реализованы все пять bullets §T08. Каждая причина внимания получает серверные capabilities/evidence/actions (14-row catalogue, UI не выводит permission из полосы); `task.resolve-attention` — один application handler с Q-14 порядком, closure-order decision→review→transition и durable outcome; `task.stop-and-cancel` — durable intent, собственный cleanup signal и bounded подтверждение owner.stop, R6, per-origin отмены, integrating boundary без rollback (finalize/already-completed | ledger cancelled | manifest+attention), restart recovery; waiting-human — durable checkpoint/wait record, освобождение capacity по таблице §7.4 (activeAttempt, без pool/llm/heavy), lease renewal >900 s, reaper не revoke'ит, crash-resumable expiry, resume ordering; decision-answer delivery — outbox stable key, steer/queue по наблюдаемому режиму, always-reconcile Host identity перед retry, ack≠completion, unknown вместо blind resend, dead session; `resume-integration` — evidence-bound `needs-attention → integrating` edge, fresh approval, ledger-keyed meta, journal A/B/C/D, refusals ничего не пишут. Миграции: `review-run-escalation`, `attempt-wait-record`, `task-stop-intent`, `integration-cancelled`, `decision-delivery` (allocator tail, frozen order). Независимые ревью (5 сессий): contracts/core/migrations FAIL→fixed (scheduler blocker), A PASS WITH FINDINGS→fixed, B/C FAIL→fixed (worker wait seam inert blocker, finalize identity, expiry resumability, moved-revision wedge, liveness/R6, durable reservations), D/E PASS WITH FINDINGS→fixed (crash-after-accept resend, wait-not-resumed leak, landed case A); все фиксы пере-проверены владельцами и delta-verifier'ом, mutation controls killed (D2b source-level, B fresh-backup window, C built-lib, D 7-cycle, E 2 build-required, A reviewer+author). Явные границы: capacity-port waiting-human delivery отложен (D-25/R8; delivery defer, не fail), delivery-status/stop UI — T10, Git ancestry/trailer negative control не представим (case B diff-hash-proven), worktree retention для non-landed resume, Q-18 discussion остаётся открытым. [T08 implementation evidence](evidence/stage5-t08-implementation-2026-11-06.md), [T08 gate evidence](evidence/stage5-t08-gate-2026-11-06.md). Контроль качества: 5 независимых ревью (T05-D2b PASS WITH FINDINGS, W1/W2 FAIL→fixed, A PASS WITH FINDINGS, B/C FAIL→fixed, D/E PASS WITH FINDINGS) + 2 delta-верификации (первая PARTIALLY→residual D6 fixed→вторая FIXES VERIFIED) + mutation controls по каждому срезу; финальный `corepack pnpm run check` — **PASS, exit 0, 2350/2350 tests, runtime/typecheck/build/smoke/citations/ledgers PASS** (987 s, TEMP/TMP вне репозитория).
- **T10 — детали, evidence и живые session links, 2026-11-07 (доставлено в рабочем дереве, план 26).** Один батчевый `factsOf(tasks)` вместо per-card чтений: attempt + attempt count, последний review, pending decision, открытая интеграция, evidence refs последнего review package и session links — каждое семейство одним `IN (…)`-запросом по своему store с лимитом 200 и per-family provenance (`review-queue|human-decisions|integration-ledger|instance-bindings|liveness-unknown|unavailable`); `board_placement` не источник. `SessionLink.active` истинно только при открытом `runtime_binding` ∧ liveness ∧ unsettled attempt, с аддитивным `activeReason` (`live|attempt-settled|session-gone|liveness-unknown`); `startedAt` — время записи binding (документировано), transcript не копируется. Web-клиент получает `uiWorkspace`/`sessions` только как optional `ctx.get`, открывает сессию после Host-проверки membership и показывает disabled-причину иначе; выдуманных URL нет. Единственный инспектор (решение 2026-11-04) дополнен фактами/provenance/причиной/списком evidence и серверными командами; тела evidence загружаются по bounded/workspace-scoped `GET /api/mywork/v1/board/evidence` с kind allowlist, лимитом 256 KiB и fence до чтения store; в snapshot тел нет, snapshot остаётся clock-free. Локали en+ru. Границы: deep link к карточке отсутствует, recovery-verbs (`resume-integration`) остаются T08/T10-остатком, evidence refs только из последнего review package, тело читается через store `find` после materialise. [Evidence](evidence/stage5-tails-2026-11-06/t10-details-implementation.md).
- **T09 — code-милстоун, 2026-11-07 (частично, план 26; полный T09 открыт).** Шесть типов ADR028 объявлены закрытым контрактом `WorkType`, `FinishCriteria` (`requiredEvidence`, `VerificationName[]`, `integrationStrategy`, `humanAcceptance`) и тотальным `resolveFinishCriteria`; ошибка — `FINISH_CRITERIA_UNMET` с полным перечнем отсутствующего. `done` требует проверенных критериев через обязательный `FinishCriteriaPort` (production в `app.ts` читает stored `ArtifactKind`s и зелёный gate-run, acceptance `none`); восемь прежних проверок и `worker-no-done` не ослаблены. Тип задачи читается из зарезервированного Beads metadata key (`mw.work_type`) в аддитивный `Task.workType` (+ `Task.workTypeProblem` для нечитаемого значения), `precheck` отказывает non-code до §9 claim (composed regression: ноль attempt/worktree/prepare/transition), `launch`/`resume` повторяют отказ. Исполняется только `code`; остальные пять типов дают типизированный `CAPABILITY_UNSUPPORTED`. Полный T09 (пять non-git execution/integration paths, publish/manual-receipt runtime, `work-acceptance` HumanDecision и его миграция, `resumeWaiting`-проверка типа, race launch/resume) не закрыт и не заявляется закрытым. **Обновлено 2026-11-09:** перечисленный остаток реализован планом 28 ([отчёт кампании](evidence/t09-full-2026-11-08/REPORT.md)); ADR028:403 no-worktree execution и non-diff review path остаются явными границами. [Evidence](evidence/stage5-tails-2026-11-06/t09-worktypes-implementation.md).
- **T05-D2a — human-gated autonomous integration, 2026-11-04 (commits `ec4402e`, `33a9c5c`):** каждое landing в общую ветку проходит через обязательный durable `HumanDecision` (`IntegrationApprovalPort`), pending-решение не производит ни graph-, ни Git-эффекта, а `integrationContinuation` сам подхватывает approved review на safety tick/activation/`resumeAdmission` под детерминированным operation id. Композиция в embedded deployment fail-closed: attention без approval — missing seam. Composed acceptance покрывает approve → gate → answer → land → gates → done на fake model; worker → reviewer reject → successor остаётся в `stage4-gate` с allow-all approval-портом, а одна сквозная цепь с model-run ревьюера — acceptance T05-D2b/T10. Stale-ответ, который нельзя вылечить повтором (артефакт/конфиг сдвинулись после вопроса), оседает durable `needs-attention`; восстановление — операторские verbs T08. Независимое ревью — PASS WITH FINDINGS (все закрыты в `33a9c5c`), delta-верификация — FIXES VERIFIED; остаточные MINOR/NIT (pending-решение с чужим config-binding остаётся answerable no-op, `finalize` legacy-строки, `details.reason`) зафиксированы в evidence и привязаны к T08/T10. Остаются: T05-D2b (failed review → durable attention), T08 delivery/yield и stop/resolve-attention, GUI/CLI inbox controls, T09 work types. Детали, findings независимого ревью и границы — [T05-D2a evidence](evidence/stage5-t05d2a-2026-11-04.md). Полный `pnpm run check` требует внешний TEMP/TMP вне репозитория (иначе real-bd фикстуры находят repo `.beads`); это environment-факт, не дефект среза.
- **GUI принят как основная версия.** Сохранить цветные пастельные колонки и смысловые host tokens. Шесть видимых колонок: «Очередь», «К запуску», «В работе», «Проверка», «Требует внимания», «Завершено». Отдельной колонки/кнопки «Закрыто» нет. `cancelled`/`superseded`, зона `cancelled`, ревизии и серверные API остаются прежними; отмена с причиной доступна через меню карточки с явным пояснением «Убирает с доски», без обещания отсутствующей колонки. Скрытая история не входит в счётчик «Все статусы» и не делает пустой вид ложным утверждением о пустом графе. Старый persisted focus `closed` показывает все видимые колонки.
- **Компоновка:** при ширине панели от 1100 px все шесть колонок целиком помещаются в доступную область, с равными гибкими ширинами; прежнее требование min-width 264 px для desktop отменено владельцем. На 640–1099 px — читаемая горизонтальная полоса с min-width 264 px и скрытым scrollbar, ниже 640 px — последовательные секции. Размер следует панели, не внешнему окну. Подписи колонок/статусов не обрезаются. При открытии 360 px инспектора side-by-side разрешён от 1460 px, чтобы доске оставалось не менее 1100 px; ниже — модальная панель, на телефоне полноэкранная.
- **Motion/accessibility:** полосы над выполняемой работой и проверкой сохраняются (2.2 s); inspector 200/150 ms, подтверждение только после ответа сервера 190 ms; reduced-motion, клавиатура, возврат фокуса, черновики и независимые поздние ответы обязательны. FLIP 190 ms реализован только для подтверждённого собственного pointer move; background/keyboard updates не получают пространственной анимации. Реализованы native drag edge autoscroll и индикатор вставки; reduced-motion отключает FLIP. При коротком viewport шапку можно прокрутить, coarse-pointer controls — 44 px, поле причины — 16 px. Новых зависимостей нет.

Проверки, перенос и очистка preview фиксируются в [GUI adoption evidence](evidence/gui-adoption-2026-11-04.md); последующая доводка, serial gate, браузерная проверка и измерения — в [GUI polish evidence](evidence/gui-polish-2026-11-04.md). Корневые build/typecheck/test/check/pack/profile используют общий workspace lock, сборка и проверка типов пакетов последовательные. Прямые package-команды обходят общий lock; параллельный clean/build во время gate запрещён. Этот результат закрывает оформление и часть interaction acceptance T10/B-30…35; session-link/evidence producers, B-37, общий performance gate и финальная профильная приёмка остаются отдельными работами.

**Актуальный статус на 2026-11-20 (append-only; история выше не переписана):** кампания 29 перевела MyWork на DSH `0.2.2-rc.5` — M0/M1 приняты, staging принят (P-17/P-19/P-20/P-21), cutover выполнен (P-23 switch/verify PASS; live-GUI на 0.2.2-rc.5, marker `28AE8D7C…`, pinned Node 24.22.1); идут P-24 и M4. **Stage 5 не закрыт**: открыты T05 (остаток), T09 (объявленные границы), T10 GUI published evidence/deep link, T17. Evidence кампании — `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/`. Строка :44 «полный T09 открыт» — историческая формулировка, снятая пометкой :34 (T09 закрыт в объявленном объёме планом 28).

**Срез 2026-11-26 (план 31, append-only):** закрыт безопасный операторский объём T17: когерентный snapshot-экспорт с строгой проверкой manifest и честным `unscannedBinary`, repair dry-run без checkpoint и commit после backup, retention только terminal board ops/delivered outbox/inbox dedup, CLI `scripts/mywork-ops.mjs`, HTTP publish route и doctor-проверки schema/seams/runtime-node. T09: `non-git-ops` исполняется без worktree, non-diff review допускается, verification-name evaluator остаётся явным opt-in (`Config.enforceVerification`), expiry re-request имеет HTTP-маршрут после hardening. T10: published evidence в инспекторе с timestamp, deep link честно сообщает «нет на этом снимке». Import (D-31-1), destructive artifact/audit retention (D-31-2), profile/quota doctor (D-31-3), archived deep link/browser acceptance (D-31-4) и глобальное включение verification (D-31-5) остаются owner-gated. T05-остаток, T11/T12/T14/T19/T20 не закрываются; Stage 5 не закрыт. [План 31](31-STAGE5-REMAINDERS-CLOSURE-2026-11-26.md), [evidence](evidence/stage5-remainders-2026-11-26/REPORT.md).

**Срез 2026-11-27 (план 32, owner-gated closures, append-only):** D-31-1…D-31-5 закрыты в объявленном объёме: derived-copy import (`imp-…`, `artifact_import`, audit не импортируется; authoritative restore — только DB backup); legal-hold таблица и консервативный предикат публикаций/review/decisions/context/checkpoint/gate/unresolved плюс явные `--delete-artifacts`/`--delete-audit` (backup-first, dry-run по умолчанию, audit через собственный tombstone); doctor profile fingerprint с baseline на mount и quota failures из call journal; T10 server-side `tombstone`-маркер задачи, `GET /api/mywork/v1/board/task`, archived/absent/unknown notice и headless-Chrome приёмка; `enforceVerification` включён глобально по умолчанию, `false` — явный исторический opt-out. Stage 5 не закрыт: T05-остаток, T11/T12/T14/T19/T20 и live visual acceptance остаются следующими кампаниями. [План 32](32-OWNER-GATED-CLOSURES-2026-11-27.md), [evidence](evidence/owner-gated-closures-2026-11-27/REPORT.md).

**Срез 2026-12-03 (план 33, T11 performance, append-only):** T11 измерен, а не оценён: `scripts/bench-board.mjs` с режимами projector/store/beads/browser, 5 cold + 50 warm, raw samples и pinned fingerprint (Node 24.22.1, SQLite 3.53.4, bd 1.3.4, Chrome 158). Warm p95 при 2000 карточках: projection+JSON ≈7.8 ms, facts SQL ≈7.2 ms, browser apply ≈1.6 ms, browser commit ≈46.3 ms; cold 2000 commit снижен с ≈1.5 s до ≈142 ms `content-visibility` containment без новой зависимости и без виртуализации. SSE slow-client держит один latest invalidate до `drain` и закрывает поток по stall bound (30 s); projection memo пишет только lease-holder, stale epoch не двигает `board_view`, follower не сбрасывает нечитаемый memo; конкурентные Beads-биндинги одной задачи сериализуются в процессе, CLI-метаданные CAS не дают — граница записана. `bd list/get` ≈1–3 s на процесс — backend/transport cost, не projection; remote SLO остаётся отдельным замером. Canonical gate: exit 0, 2837/2837, plan/ledgers PASS; независимое ревью и delta-проверки без открытых BLOCKER/MAJOR. Приёмка T11 и live visual acceptance остаются за владельцем; зафиксировано в `79f80e1`. [План 33](33-STAGE5-T11-PERFORMANCE-2026-12-03.md), [evidence](evidence/stage5-t11-2026-12-03/REPORT.md).

**Срез 2026-12-05 (T12 bulk, клавиатура и доступность, append-only):** поверх `79f80e1` реализованы клиентский мультивыбор (`board/selection.ts`), roving-фокус и детерминированный fallback (`board/keyboard.ts`), пересечение легальных целей и replay-safe batch-перемещение через `POST api/mywork/v1/board/moves` с per-card результатами (`moves.ts`, `view.ts`), токенные правила `forced-colors`/`prefers-contrast: more`/`prefers-reduced-motion`/`320px` reflow (`styles.ts`) и словари `en+ru` (`locales.ts`). Полный прогон тестов: **2873/2873 PASS** (`fail 0, skipped 0`); live headless-Chrome приёмка `scripts/t12-browser-acceptance.mjs` PASS (light 21:1, dark+high-contrast 17.21:1, `reduced-motion`, `Shift+Space`, `Ctrl+A` cap 20, exact `operationId` replay, возврат фокуса, `320px` reflow 320/320). Живой NVDA-прогон и приёмка в хост-оболочке — за владельцем; Stage 5 не закрывается. [Отчёт](evidence/stage5-t12-2026-12-05/REPORT.md).

**Срез 2026-12-10 (live-композиция доски, append-only):** закрыт разрыв live-развёртывания, из-за которого живая доска отвечала `unavailable` с самого cutover 2026-11-19: в профиль ушли только бандлы controller+web, а taskgraph-строка beads не имела канала публикации. `@dsh-mywork/beads-adapter` опубликован третьим бандлом — собственный `cordis.patch.yml` со строкой `mywork-beads-taskgraph`, декларация `dsh.bundle.patch` в манифесте (её загрузчик DSH требует от каждого `dsh.profile.bundles`), третий тарбол в `scripts/pack.mjs` (урок F-1 применён к адаптеру); строка по-прежнему ничего не чинит сама (ADR023). Живой профиль `profiles/web`: dep-тарбол + `dsh.profile.bundles` + конфиг строки (`cwd: H:/Repo/DSH-MyWork`, `timeoutMs: 60000`); pack-каталог `C:\DSH-Backups\migration-20261119-rc5\mywork-pack\` (отсутствовал на диске) восстановлен со всеми тремя тарболами. Живая приёмка 2026-12-10 через штатный лончер: doctor `taskgraph.adapter ok — beads (taskgraph/v1) is registered`, lease active (epoch 13), снапшот `panelState: ready` с writable `moves`; карточка `mw-kq9`, созданная `bd create`, появилась на доске (zone=ready, boardRevision 3) и оставлена владельцу для проверки переносов. Границы: worker-швы (run/isolation/context) в живом профиле намеренно отсутствуют — развёртывание «только доска», попытки не запускаются (doctor честно предупреждает); memory-строка beads остаётся opt-in; постоянный экземпляр веба — за владельцем (`dsh-web.cmd`); `bd serve` (HTTP) записан как будущая измеряемая опция против ≈1–3 с/процесс (оговорки атомарности embedded-dolt), в этом срезе не принят. Stage 5 не закрывается. [Отчёт](evidence/stage5-live-beads-2026-12-10/REPORT.md).

## 2. Доказательства, метод и ограничения

### 2.1. Как собирался материал

Запущены **8 независимых исследовательских сессий `opencode2` v2.2.5**, модель **`opencode-go/deepseek-v4.1-flash#max`**, агент `plan`, по три одновременно. Темы: A — UI/SSE/доступность; B — durable runtime; C — SQLite/безопасность; D — память/evals/эксплуатация; E — исходники Harness²; F — сторонние интеграции; G — практики до cutoff; H — plugin/protocol boundaries. Все восемь завершились с exit 0. Список с session IDs и временем: [manifest](evidence/research-2026-11-02/manifest.json). Полные отчёты: [A](evidence/research-2026-11-02/A-stage5.md), [B](evidence/research-2026-11-02/B-runtime.md), [C](evidence/research-2026-11-02/C-storage.md), [D](evidence/research-2026-11-02/D-quality.md), [E](evidence/research-2026-11-02/E-harness2.md), [F](evidence/research-2026-11-02/F-integrations.md), [G](evidence/research-2026-11-02/G-practices.md), [H](evidence/research-2026-11-02/H-platform.md).

Модель и вариант проверены не только по CLI аргументам: sanitized export каждой сессии подтверждает `providerID=opencode-go`, `id=deepseek-v4.1-flash`, `variant=max`, `outcome=succeeded`, включая assistant messages. [Метаданные проверки](evidence/research-2026-11-02/session-model-verification.json) не содержат transcript bodies.

Первоначальный запуск с доступом к приватным исходникам был отклонён automatic approval review как sensitive egress. Поэтому DeepSeek-сессии исследовали только публичные источники из отдельного TEMP-каталога; основной Codex самостоятельно исследовал локальный код, тесты, отчёты и DSH source. Это разделение принципиально: внешние отчёты не являются аудитом приватного MyWork. Первый маршрут `opencode/...` вернул 402 Insufficient account funds; успешные исследования выполнены через `opencode-go/...` с той же моделью и вариантом `max`.

Внешние выводы сверялись с кодом. Дополнительно основной агент прочитал 14 файлов upstream Harness² и конкретные исходники/манифесты девяти сторонних проектов на закреплённых SHA через публичный GitHub API без авторизации. Метаданные: [основная таблица](evidence/research-2026-11-02/public-integrations.json), [alt-coder](evidence/research-2026-11-02/alt-coder-tree.json), [дерево upstream](evidence/research-2026-11-02/harness2-tree.json).

### 2.2. Уровни достоверности

- **C — подтверждено:** текущий исходник и/или выполненный self-check. Это не обязательно полная production-приёмка.
- **G — пробел реализации/композиции:** нужный контракт/путь отсутствует либо не подключён. Не выдаётся за регрессию.
- **R — риск:** обнаружена опасная граница, но конкретный отказ не воспроизведён.
- **H — историческое свидетельство:** ранее записанный отчёт; повторного прогона в этой кампании могло не быть.
- **P — предложение:** выбранное архитектурное решение или новый целевой SLO; не измеренный результат.

Живой профиль, launcher и конфигурация пользователя этой кампанией не менялись; продуктовый код не исправлялся. Результат — план и проверяемые материалы. Удалённый CI, полноценный GUI/AT и model-backed Harness²-бенчмарк не запускались. Ранее выполненные миграционные проверки обозначены H, а не повторно выданным PASS.

**Baseline первоначальной кампании:** `corepack pnpm run check` завершился **exit 0** на Node `24.22.1`: typecheck/build/smoke, **1778/1778 tests PASS**, fail/cancelled/skipped **0**, citation gate PASS (`scope=full`, 59 исторических advisories), repository ledger PASS (56 карточек, mismatch 0). [Полный лог](evidence/research-2026-11-02/local-check.log). Exact-target compatibility также **PASS, 12 verdicts**: [лог](evidence/research-2026-11-02/compatibility.log). Node22 полная матрица в этой кампании повторно не запускалась; независимо прочитана встроенная SQLite `3.50.4` у Node22.19.0. При ревью документа полный suite повторно не запускался: продуктовый код и HEAD не менялись. Зелёные существующие тесты не опровергают новые воспроизведения, отсутствующие в их сценариях.

### 2.3. Самостоятельные воспроизведения

Выполнен [probe-board-boundaries.mjs](evidence/research-2026-11-02/probe-board-boundaries.mjs), результат [лог](evidence/research-2026-11-02/probe-board-boundaries.log), exit 0. Это assert-based self-check поверх настоящего хранилища и текущих библиотек; `tests 0` в footer означает отсутствие зарегистрированных `node:test` cases, а не отсутствие выполненных assertions.

1. Переход графа `ready → blocked` успешен, запись placement искусственно падает; pending сохраняет причину. После сдвига часов на retention + 1 ms повтор того же operationId удаляет pending и получает `STALE_COLUMN_REVISION`. Граф уже `blocked`; записи восстановления больше нет.
2. `graphTimeoutMs=10`, но зависшее `graph.list()` внутри `board.fresh()` держит move pending через 70 ms. Разрешение отложенного чтения освобождает команду. Значит, command timeout не ограничивает этот участок. Это доказательство дырки в границе deadline; не утверждение, что любой Beads-вызов висит бесконечно: у process runner есть собственный timeout.

Отдельно измерена [проекция 100/500/1000/2000 карточек](evidence/research-2026-11-02/probe-board-scale.log): настоящая SQLite + in-memory graph, без Beads/HTTP/DOM. Первый проход соответственно около **5.0 / 2.2 / 2.8 / 5.9 ms**; JSON **18 245 / 88 345 / 175 845 / 352 845 bytes**; повторные проходы для 2000 — **3.9–5.8 ms**, пять samples. Это microbenchmark, не p95 production и не обоснование «UI уже быстрый».

При ревью выполнен [probe-runtime-outcomes.mjs](evidence/plan-review-2026-11-02/probe-runtime-outcomes.mjs), [лог](evidence/plan-review-2026-11-02/probe-runtime-outcomes.log), exit 0: реальные DshAgentRuntime/AttemptRunPort поверх scripted Host/owner, без LLM. (а) Idle с подготовленной причиной `error` возвращает `completed`; причина terminal turn не читается. (б) Abort наблюдения возвращает `cancelled`, но owner.stop не вызывается и owner остаётся running. Это доказывает недостаточность текущей семантики портов для автоматического success/stop, а не обход task.done gates или отказ настоящего Host в production.

## 3. Что считается лучшей практикой к сентябрю 2026

Здесь нет универсального «самого современного framework». Выбирать следует сочетание надёжности, измеренного качества и полной стоимости на решённую задачу. Выводы ниже — применение первоисточников к проверенному состоянию MyWork.

| Практика и первичный источник | Что применить в MyWork |
|---|---|
| Простые композиционные patterns, workflows отдельно от автономного выбора; Anthropic, [Building effective agents](https://www.anthropic.com/research/building-effective-agents), 2024-12-19 | Сохранить детерминированный control plane. Модель не получает право менять lease, contract, gates и интеграционные инварианты. |
| Ограниченный высокосигнальный контекст; [Context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), 2025-09-29 | Discovery → отбор → материализация → frozen snapshot; byte/token budgets; progressive disclosure skills. Не загружать весь корпус `.work/` в каждую попытку. |
| Небольшие завершённые порции работы и передача проверяемых артефактов; [Effective harnesses](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents), 2025-11-26 | На границе сессий сохранять intent, base/head SHA, выбранные ревизии, pending decisions, checkpoint и тестовые evidence. Чат не является состоянием workflow. |
| Eval оценивает outcome и transcript, несколько trials, code/model/human graders; [Demystifying evals](https://www.anthropic.com/research/demystifying-evals-for-ai-agents), 2026-01-09 | Отдельно считать correctness, safety, reliability, стоимость и latency. Наличие красивого final response не равно успешно завершённой операции в БД/Git. |
| Отделённый evaluator и структурированные sprint contracts; [Harness design](https://www.anthropic.com/research/harness-design-long-running-apps), 2026-03-24 | Существующий независимый review укреплять, а не обходить self-reflection. Добавлять роль только при показанном выигрыше; стоимость многоролевого harness существенна. |
| Эффект harness зависит от модели и задачи; [Beyond the Model](https://arxiv.org/abs/2609.32459), v1 2026-09-26 | Сравнивать на своём наборе и той же модели. Не предполагать, что дополнительные generalist subagents или компрессия всегда улучшают кодинг. |
| WAL — один writer, короткие транзакции, локальная ФС; [SQLite transactions](https://sqlite.org/lang_transaction.html), [WAL](https://sqlite.org/wal.html) | SQLite-транзакция защищает SQL, а lease/fencing — право выполнять внешнюю работу. Они нужны на разных границах. Не размещать общий WAL на сетевом диске. |
| Версионный внешний протокол; [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28) и [security guidance](https://modelcontextprotocol.io/specification/2025-11-25/basic/security_best_practices) | MCP не заменяет durable workflow и не нужен как внутренний IPC MyWork. Не смешивать редакции протокола; session ID не является авторизацией. |
| Drag должен иметь single-pointer альтернативу, понятный фокус и программные status messages; [WCAG 2.2](https://www.w3.org/TR/WCAG22/), [Dragging Movements](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements), [APG dialog](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/) | Кнопка/меню перемещения и клавиатура, затем проверка реальным screen reader. Не добавлять `role=grid`, если полная grid navigation не реализована. |

Living docs прочитаны в ноябре: их текущие API-подробности сами по себе не доказывают состояние в сентябре. Для строгого исторического сравнения используются датированные статьи, версии спецификаций и tagged sources. Числа улучшения из чужих экспериментов не переносятся на MyWork. Современные agent SDK/Temporal/DBOS/ADK полезны как альтернативы, но установка второго workflow authority сейчас увеличит число crash windows и усложнит миграцию.

## 4. Фактическая реализация и важные разрывы

### 4.1. Что сохранять и переиспользовать

| Подсистема | Проверенный носитель | Решение |
|---|---|---|
| Состояния, authority, transitions, routing/budget | `packages/contracts/src`, `packages/core/src`, `packages/scheduler/src` | Сохранять; новые команды проходят те же проверки. |
| Durable execution/claim/review/integration | `packages/execution/src/{service,worker,review-queue,integrator}.ts`; controller composition | Развивать текущие state machines, не создавать второй оркестратор рядом. |
| Хранилище, migrations allocator, inbox/outbox, artifacts/audit | `packages/storage/src`, `packages/evidence/src`, `controller/src/migration-allocator.ts` | Новая схема получает номер у аллокатора; запись состояния и публикация события — в согласованной транзакционной границе. |
| Runtime DSH | `controller/src/dsh-session.ts`, `attempt-run.ts`, `instance-binding.ts` | Сохранять недавнее inspect/resolveAgent adoption, exact session ID, immutable workspace и effective cwd проверки. Не возвращать create-on-resume. |
| Доска | `controller/src/board-{read,commands,store,schema}.ts`, `core/src/board-resolve.ts`, `web/src/client` | Срезы 1 и 2 уже есть. Проекция не становится authority над task state; 9 зон контракта / 7 UI-полос сохраняются. |
| Контекст, skills и memory policy | `core/src/{context,skill,memory,team}.ts` | Существующие fabric/registry/trust boundaries использовать при подключении production consumers. |
| Платформенные seams | `connection.requestRejection`, `ctx.webServer`, DSH sessions/agents, token-meter, catalog, client slots | Не писать вторую auth/model/session/token систему. Реальный mount/conformance важнее похожей структурной TypeScript-типизации. |

### 4.2. Самый важный deployment gap

**G, P0 для автономной поставки.** `packages/controller/src/index.ts:653` передаёт в `createMyWorkApplication` runtime, gatePolicies, clock, adapters и liveness, но **не** `attemptIsolation`, `attemptContext`, `reviewEvidence`, `integrationAttention`, `tokenMeter`. Поля поддерживаются app, однако поставляемый `apply()` их не компонует. `attemptRuntime: live` намеренно недостаточен — это прямо сказано в Config.

Проверяемые guards: `app.ts:974` формирует missingAttemptSeams; `app.ts:999` — integrationMissingSeams; `app.ts:1022` — reviewPathMissingSeams. Значит, успешные `tests/stage4-gate.test.mjs` доказывают правильность явно скомпонованного application с тестовыми/инъецированными портами. Они не доказывают, что обычная установка двух tarballs даёт полный production pipeline. Это не найденная регрессия: нынешний код честно fail-closed. Следующий этап должен завершить deployment, а не перекрасить статус готовности.

Дополнительно `index.ts:681` создаёт BoardRead без `attemptsOf`: предусмотренный счётчик попыток не появляется от одного наличия поля `BoardCard`. Сходным образом поддержка attention/session fields в UI не означает наличие их authoritative producer.

Одной передачи пяти отсутствующих ports недостаточно. Самостоятельный разбор consumers выявил ещё четыре незамкнутых пути:

1. `execution/src/worker.ts:851` сохраняет материализованный snapshot как artifact, но `buildAttemptPrompt:478` не принимает его содержимое; runAttempt передаёт только task instructions/identity/worktree. Host может добавлять собственный контекст, но доставка именно выбранного MyWork snapshot в модель не доказана. Resume заново вызывает materializeContext вместо чтения неизменяемого artifact.
2. `controller/src/admission-routing.ts:494` намеренно возвращает `unrouted` для review admission. ReviewEvidencePort собирает evidence, а reviewPath.rule принимает уже готовый verdict. Отдельного production runner независимого reviewer и автоматического продолжения approve → integrate/finalize нет. Stage4-тесты вызывают эти методы явно.
3. `core.stepBudget` и `chargeConsumption` не имеют production callers в packages; созданный app.budgetMeter не превращает их в per-request guard/accounting. TeamStateStore читает declarations, но поставляемого validated writer для них ещё нет. Сиды SQL в тестах не заменяют настройку deployment.
4. `AgentRuntimeStatus.running=false` не содержит причины завершения; cancellation observation не останавливает owner (§2.3). Для HumanDecision отдельно нужен nonterminal yield: закрытие turn ради человека не должно завершать attempt и запускать review.

Эти разрывы включены в T05–T08 как обязательные результаты. `missing=[]` и `.composed=true` — только structural gate, после него требуется наблюдаемый end-to-end progress без ручных внутренних вызовов стадий.

### 4.3. Состояние миграции платформы

Источники H: `02-PLATFORM-DELTA-0.2.1-rc.5.md`, `.work/reports/dsh-migration-2026-10-31.md`. Уже сделаны exact compatibility pins, TS6/Cordis обновление, матрица Node 22/24, cold adoption реального Host без create/prompt, clean-profile mount, защитный staging preflight и backup/restore drill.

Осталось: 64 записи locale drift; точное воспроизведение remote UI posture warning для native route; paired/unpaired GUI/LAN acceptance; окончательная проверка всех установленных плагинов; полноценный worker → checkpoint SQLite → restart → review → integration; согласованный повтор bounded canary после корректировки контекста/бюджета. Прошлый canary создал файл, но остановился на гейте 100000 tokens; итог не был accepted. Бюджетные counters не сбрасывать, старый run не объявлять успешным. Рабочий launcher не переключать в рамках исполнения одного лишь этого плана.

## 5. Реестр находок и улучшений

Новые IDs **S5-01…S5-17**, чтобы не столкнуться с историческим R-реестром. S5-13…17 добавлены ревью второй редакции.

| ID | Приоритет / класс | Находка, подтверждение и действие |
|---|---|---|
| S5-01 | P1 C | `board-store.ts:461` удаляет все старые board_operation без различия pending/final; `board-commands.ts:540` запускает prune до replay. Воспроизведена потеря pending/reason после retention. Хранить незавершённые операции до разрешения/явного завершения восстановления; terminal rows чистить отдельно. |
| S5-02 | P1 C | `board-commands.ts:558` ждёт `board.fresh()` вне deadline; `board-read.ts:478` ждёт граф; `fresh():620` ждёт inflight. Воспроизведена блокировка дольше graphTimeoutMs. Нужен ограниченный read cycle с защитой от позднего publish и доступным degraded ответом. |
| S5-03 | P1 C/R | CI и engines допускают Node 22.19.0 с SQLite 3.50.4. [WAL-reset](https://sqlite.org/wal.html#walreset) исправлен в 3.51.3, backports 3.50.7/3.44.6. Локальный 24.22.1/3.53.4 безопасен относительно этой ошибки; фактическая corruption не воспроизводилась. Проверять SQLite runtime и обновить поддерживаемую Node 22 patch-line либо исключить её из production. |
| S5-04 | P0 G | Поставляемая Cordis row не связывает полный pipeline (§4.2). Нужна одна поддерживаемая production composition с явным workspace declaration и fail-closed diagnostics. |
| S5-05 | P1 G | Durable HumanDecision и B-37 отсутствуют. `integration.ts:149` прямо описывает отсутствующую сущность; имеются writer interfaces, но не общий lifecycle ответов. Оператор может видеть внимание без рабочего разрешения причины. |
| S5-06 | P1 G | `memory-native/src/native.ts:92` — Map, долговечность явно отсутствует. Это корректно задокументированный baseline, но не long-term memory. Подключить durable provider, а не выдавать Map за persistent storage. |
| S5-07 | P1 H/G | Rc.5 source/build/adoption успех не завершает production acceptance (§4.3). Нужны доказательства реальной законченной работы, использования production SQLite checkpoint, отсутствия лишних model calls после restart и реальных permission/budget checks. |
| S5-08 | P2 R | Реализовано 2026-11-06: первый `res.write === false` закрывает/destroy stream и очищает subscription/timer; каждый client `onopen` обновляет snapshot. Slow Writable/reconnect регрессии добавлены в существующие `web-routes`/`web-board` suites. [Проверки и границы](evidence/stage5-review-fixes-2026-11-06/REPORT.md); остальные performance gates T09 остаются открытыми. |
| S5-09 | P2 R | `board-read.ts:309` может делать per-task `attemptsOf` через неограниченный Promise.all; partial backend использует ready/blocked + get на каждый ID. В текущем host attemptsOf не подключён. Сразу дать batch read для новых facts, не запускать 2000 отдельных запросов при подключении B-36. |
| S5-10 | P1 R/H | Beads metadata/revision CAS остаётся отдельной границей; binding использует read/check + `--if-status`, что не эквивалентно атомарной проверке всей metadata revision. Нужен deterministic race test и capability-policy. Не обещать exactly-once внешних эффектов без backend support. |
| S5-11 | P2 R | `board-store.ts:365` пишет projector memo без проверенной ownership/monotonicity-политики на этой границе; `board-read.ts:394` swallow save failure с повтором позднее. Уже есть retry и epoch protection при unreadable memo. Проверить read-side split brain, failure-before-crash и stale epoch update; не объявлять доказанную потерю ревизии без такой проверки. |
| S5-12 | P2 G | Много Q/B пунктов остаются contracts/library/tests или частичным UI, а historical README содержит промежуточные snapshots. Нужна одна evidence-backed readiness matrix вместо ручного вывода «этап выполнен» из числа тестов. |
| S5-13 | P0 G | Frozen snapshot существует как evidence, но не входит в buildAttemptPrompt; resume повторно материализует его (§4.2). T06: единый immutable snapshot → bounded model payload → session evidence, проверяемый по hash; recovery загружает его из store. |
| S5-14 | P0 G | Нет автономного production consumer review admission, независимого model reviewer и продолжения approval → integration/finalization. T05: отдельный ReviewQueue path, verdict привязан к exact head/evidence, продолжение recoverable; не проталкивать review через worker ClaimSaga. |
| S5-15 | P0 G | Budget/step policies не вызываются на каждом реальном request, durable declarations read-only. T05: declaration writer, reservation/guard/usage settlement на Host boundaries; счётчик контекста не выдавать за стоимость всех вызовов. |
| S5-16 | P1 C/G | Idle mapped to completed без terminal reason; abort observation mapped to cancelled без stop owner (§2.3). T05: typed run-scoped terminal observation; T08: stop → подтверждение → settlement/release. Unknown сохраняет владение и recovery. |
| S5-17 | P1 G/P | У попытки нет durable human-wait/yield, а idle завершает её. T07 задаёт контракт suspension, T08 подключает lifecycle; turn/model capacity освобождаются, task ownership не теряется. Добавление enum/schema требует явной миграции и проверки всех consumers (§7.4). |

**Важное ограничение S5-03:** upstream SQLite описывает эту гонку как редкую и не аварийную ситуацию. Здесь это основание обновить compatibility policy перед расширением числа соединений, а не заявлять существующий инцидент. Проверка «SQLite >= 3.51.3» должна учитывать документированные patched branches, иначе исправленные 3.50.7/3.44.6 будут ошибочно отвергнуты.

## 6. Сверка оставшихся B- и Q-шагов

Обозначения: **готово** — есть реализация и профильные проверки; **частично** — нужен конкретный остаток; **новое** — путь пока не реализован; **истор./не выбран** — не возвращать в очередь. Готовность не подменяет окончательную эксплуатационную приёмку.

### 6.1. Stage 5 / поверхность

| Старые шаги | Состояние на HEAD | Остаток / новые задачи |
|---|---|---|
| B-01, B-01a | Базовая линия/пакет есть; baseline документов устарел | Зафиксировать нынешние evidence и новые находки: T01, T20. |
| B-02…B-08, B-10…B-16 | Реализованы в двух срезах: zones→lanes, resolver, rezone/reorder, persistence/CAS/replay, snapshots/degradation/SSE | S5-01/02/08/11; расширение facts без переписывания resolver: T02/T03/T10/T11. |
| B-04L, B-05L | Не выбран D02=B | Не исполнять: D02=C уже реализован. |
| B-09 | Частично: session contract без полного живого producer/navigation | T10: SessionLink из binding/liveness + поддерживаемый client navigation. |
| B-17 | Новое/не завершено для legacy-пути | T14: readonly importer/compat reader; отсутствие графа продолжает означать unavailable. |
| B-18…B-20 | HTTP fence и snapshot/events/moves есть; B-19 покрыт только реализованными маршрутами | T07/T08 добавляют команды/гейты с тем же envelope, auth, idempotency и limits. |
| B-21, B-22 | Альтернативный transport/spike, D01=R2 выбран | Не мигрировать на Typert/MCP ради новизны. Возвращаться только при исчезновении текущего host seam. |
| B-23 | Нет общего CLI-пути для оператора | T08/T17: CLI вызывает те же application commands; прямой SQL CLI запрещён. |
| B-24…B-31, B-33 | Пакет/loader/slots/store/theme/locales/layout/cards/banner работают | Новые поля, новые состояния recovery и проверка rc.5 GUI: T10/T12/T19. |
| B-32 | Нет подтверждённой браузерной матрицы 100–2000/виртуализации | T11: сначала измерение, затем только необходимая виртуализация. |
| B-34 | Одинарное keyboard/menu перемещение и batch API есть; UI multi-select нет | T12: multiselect/bulk с per-card result, частичным успехом, сохранением фокуса. |
| B-35 | DnD и причины есть | Не повторять; T12 расширяет accessibility и виртуализированный вариант при необходимости. |
| B-36 | Inline CardDetails есть, полноценной detail surface/session link/evidence нет | T10. |
| B-37 | Причина attention предусмотрена; resolve-attention / stop-and-cancel отсутствуют | T07/T08/T09, раньше graph/calendar/редактора. |
| B-38 | Graph/calendar отсутствуют; timeline был опционален | T13: graph+calendar; timeline отложен до пользовательского сценария и measured need. |
| B-39, B-30a, B-39a | Локальные ручные прогоны H есть; полная новая acceptance matrix не закрыта | T12/T19: keyboard, pointer alternative, AT, themes, reduced motion, zoom/reflow. |
| B-40/B-41/B-44 | Legacy preview/import/dry-run/verification не завершены | T14. |
| B-42 | Изменение живого профиля отдельно ограничено предыдущими решениями | T19 готовит пакет cutover/rollback; фактический cutover — самостоятельная разрешённая операция после гейтов. |
| B-43 | Полная матрица 33 сценариев не закрыта | T20: каждый сценарий получает evidence, actual result и статус; пропуск не PASS. |
| B-45 | Idea Bank как полноценная сущность не завершён | T13: идея не task до явной конверсии. |
| B-46/B-47 | Нет полного Team/Settings/Role Lab/Activity интерфейса | T15: сначала безопасные редакторы существующих сущностей и read-only audit. |
| B-48 | Declarative procedure runtime/editor не завершён | T16: сначала validation/versioned runtime, затем editor того же JSON; не строить второй engine. |

### 6.2. Качество и эксплуатация

| Старые шаги | Текущая оценка | Решение |
|---|---|---|
| Q-01/Q-02 | Context fabric/skill registry и attempt port есть, deployment consumers не замкнуты | T05/T06: production providers, реальный frozen context и skills. |
| Q-03…Q-05 | Memory policy/conformance есть; native Map не durable; external backend не гарантирован установкой controller/web | T06: durable provider, namespace/trust/version conformance, restart test. |
| Q-06 | Frozen snapshot artifact и run checkpoint существуют; нельзя повторно считать всё новым | T05/T06: проверить полный cold restart production SQLite и ревизии/окна, добавить только недостающую долговечность. |
| Q-07 | Token budget есть; byte-budget всех materialized items/transport нужно проверить | T06: UTF-8 bytes, mandatory overflow, giant tool output, explicit refusal. |
| Q-08 | SessionLink незавершён | T10. |
| Q-09…Q-19 | Нет законченного durable HumanDecision lifecycle | T07/T08: ASK/DECIDE/audit/CAS/replay/delivery, nonterminal yield; turn/pool/LLM освобождаются, task ownership и activeAttempt сохраняются. |
| Q-20…Q-23 | WorkType/FinishCriteria/general non-Git acceptance не завершены | T09: явные виды работ и принимающий actor; code path остаётся строгим. |
| Q-24…Q-26 | Role strategy API и proposal carrier есть; полного learner/promotion workflow нет | T18: No learning либо candidate; offline eval → shadow → canary → stable, crash-safe/idempotent. |
| Q-27/Q-28/Q-30 | Audit/telemetry/budget/breakers реализованы библиотечно | T04/T05/T17: реальный meter/usage и диагностика в deployment; не писать второй счётчик. |
| Q-29 | ProviderConcurrency требует сверки с actual Host admission | T05: один reservation source, удержание/release на реальном run lifecycle, без double counting. |
| Q-31/Q-33 | Нет общей эксплуатационной doctor/conformance команды | T17. |
| Q-32/Q-34/Q-35 | Beads, sessions и model availability имеют проверки | Не повторять с нуля; T04/T05 дополняют rc.5 live contract и rate/variant evidence. |
| Q-36…Q-38 | Worker allowlist и deny-only auto-review уже есть; не считать их отсутствующими | T08/T16/T18 проверяют новые команды на тех же запретах; health exposes violations. |
| Q-39 | Нужен единый end-to-end body scanner на новых import/export/memory surfaces | T06/T14/T17: использовать существующую PII-политику, negative canaries до записи и перед выдачей. |
| Q-40 | Retention primitives существуют; pending/gates требуют отдельной политики | T02/T07/T17: не удалять unresolved state или единственное recovery evidence. |
| Q-41 | Нынешние execution checkpoints не доказывают restart новых gates | T07/T08: restart с открытым решением, ответ после смены lease и delivery acknowledgement. |
| Q-42 | Canonical migrations/allocator уже есть | Сохранить, добавить новые схемы через него; не перенумеровывать старые allocations. |
| Q-43/Q-44 | Полный evidence export/import/repair не реализован как безопасный операторский путь | T17: versioned manifest, hashes, dry-run, unknown schema refusal, backup-first. |
| Q-45/Q-46 | Пакеты, pins, CI matrix и прежний milestone есть | T04/T19/T20: обновить SQLite safety/rc.5 acceptance, не пересоздавать milestone задним числом. |
| Q-47 | Operational v0.1 acceptance ещё не доказана | T20; успех всех обязательных сценариев на чистой установке и восстановленной копии. |

## 7. Выбор архитектуры: лучшие альтернативы и принятое решение

### 7.1. Долговечность и topology

| Вариант | Выгода | Цена/риск | Решение |
|---|---|---|---|
| Существующий MyWork application, embedded/resident modes, SQLite/lease | Максимальное использование уже проверенного кода и схем | Нужно закончить production wiring и поддержку shutdown/recovery | **Выбран.** Embedded для интеграции; поддерживаемый resident профиль — когда работа должна переживать UI lifecycle. |
| Новый Node orchestrator sidecar + собственный REST/DB слой | Изоляция plugin reload | Повтор control plane, новые IPC/auth/installer/ownership boundaries | Не вводить новый оркестратор. Если нужна отдельная жизнь процесса, запускать существующий application в resident mode. |
| Temporal/DBOS/LangGraph/ADK как новый authority | Готовые replay/visibility/workflows | Миграция ответственности за durable state, две истории истины, новые зависимости | Отложено. Триггер: доказанная необходимость multi-host execution или невозможность удовлетворить recovery SLO текущим runtime. |

OS-level lock может быть дополнительной оптимизацией singleton, но не заменяет SQL lease/epoch и не является обязательным вторым источником владения. «Exactly-once» для произвольной модели, процесса и Git/Beads одновременно не обещается: нужны at-least-once recovery, стабильные keys, идемпотентные операции, CAS/fencing и явное unknown outcome.

### 7.2. HumanDecision, workflow и UI

- **HumanDecision:** переиспользовать текущие authority/meta/audit и IntegrationAttentionWriter; добавить одну durable сущность с lifecycle. Альтернатива «вопрос в чате» не переживает restart и не даёт CAS/replay; rejected.
- **Procedure:** декларативный versioned graph и валидатор рядом с domain contracts; выполнять через нынешние task/attempt/review/integration. Не регистрировать MyWork как конкурирующий платформенный workflow engine. Visual editor появляется только после headless execution/validation.
- **UI transport:** сохранить HTTP + SSE invalidate/resnapshot и host fence. Новый MCP/WebSocket/Typert не решает текущих отсутствующих команд. Курсор — identity проекции, а не обещание replay каждого доменного события.
- **Memory:** для обязательного долговечного минимума выбрать SQLite provider внутри существующего memory-native пакета с тем же MemoryProviderPort; process-local provider оставить честно ephemeral для тестов/явного режима. Внешний OpenViking/Beads — optional provider по capability/conformance, не обязательная новая инфраструктура. Он не получает права менять role contract или active strategy.
- **Performance:** сохранить чистый projector. Сначала измерить bd/list/serialization/DOM; не переписывать его под индексный сервис или event sourcing всей доски при локальных 4–6 ms на 2000 карточек.

### 7.3. Schema ownership прошлых этапов

R-55 не требовал DDL в contracts. Он фиксировал временное владение team schema в controller с обещанным планом переноса и отсутствие явных authority domains для roster/workspace declarations; триггер armed scheduler уже сработал. Поэтому нельзя объявить долг закрытым, просто оставив файлы на месте.

Выбор для T05: добавить domain types/validation и authority domains в contracts/core, validated declaration writer с CAS/revision — в текущем controller storage owner. DDL пока остаётся в controller: новый registry package только ради переноса строк не нужен. Оформить явную актуализацию disposition R-55 с причиной и проверяемым триггером переноса — второй независимый consumer/backend владельца declarations. Migration names/versions и данные сохраняются. До записи этого решения и проверки authority долг остаётся открытым; SQL в contracts не переносится.

### 7.4. Human wait, ресурсы и граница доверия

| Вариант | Последствие | Выбор |
|---|---|---|
| Блокирующий ask либо running без durable suspension | Занятый turn или ложный success после idle, потеря ожидания при restart | Отклонён. Короткий askTimed может быть UX-обёрткой, но не authority. |
| Завершить attempt и создать новый после ответа | Другие attempt/fence/context, риск повторного выполнения; нарушает обещание продолжения той же живой попытки ADR-034 | Не использовать как обычный ответ. Только явный recovery/retry после утраты старой сессии. |
| Только existing waiting-external | Освобождает LLM, но RESOURCE_STATE_CHARGES продолжает занимать poolSlot; многодневные решения могут блокировать worker pool | Для human-wait недостаточно. Существующую семантику внешних tools не менять. |
| Nonterminal waiting-human + durable decision binding | Требует согласованной правки enums/переходов/проекций, зато различает ожидание и выполнение | **Выбран P:** AttemptState и ResourceState `waiting-human`; activeAttempt=true, poolSlot/llmSlot/heavyToolSlot=false. Task остаётся executing с gate/wait badge; scheduler не допускает второй attempt этой задачи. |

T07 определяет и тестирует переходы `running → waiting-human → running` и terminal cancel/revoke/stale; T08 подключает их к реальному runtime. Перед yield durable сохраняются decisionId, exact session/run/turn boundary, frozen snapshot ref, fence/epoch и checkpoint. Worker turn останавливается на подтверждённой безопасной границе; только после прекращения model/tool работы освобождаются capacity charges. Crash до подтверждения оставляет старые charges до reconcile, а не ложный idle. `settled_at` не ставится: partial unique task lease сохраняет владение. Lease продлевает действующий controller; обычный no-progress detector не считает открытый pending gate зависшим model run, но deadline gate продолжает действовать. При failover используется текущий reconcile/adoption с новым epoch, а не безусловное принятие старого lease.

После ответа сначала durable answer/outbox, затем reacquire pool/provider capacity, верификация scope/lease/head, доставка в прежнюю session. Переход в running — после подтверждённого принятия continuation; доставленный ответ не означает исполненный ответ. Deadline проверяется при новом answer commit, уже принятый до срока ответ не отменяется из-за задержки outbox. Истечение pending gate даёт needs-attention; expired решение не становится answered задним числом. Если suspended owner подтверждённо quiescent, соответствующий worker attempt завершить как timed-out и освободить task lease, сохранив worktree/context как recovery evidence; при неизвестном owner сначала reconcile. Продолжение после expiry — явный retry с provenance и новым attempt через легальный needs-attention → ready, а не скрытое needs-attention → executing. Gate на интеграцию terminal worker не оживляет его; expiry такого gate оставляет integration в needs-attention для операторского решения.

Ответ человека нельзя доверять по полю actor в JSON. Нынешний HTTP fence доказывает допустимость запроса, но сам не возвращает principal. Для первой single-owner поставки выбрать server-stamped owner actor только из подтверждённого owner/operator route; non-owner paired callers — отказ, пока их policy явно не авторизована. Использовать Host remote-access principal в supported invocation, а для raw route требовать его bridge к owner boundary; без этого DECIDE fail-closed. Модельный tool handler не получает owner command capability. Раздельную атрибуцию нескольких людей не обещать до реального principal port.

## 8. Harness²: что это и как его включать

### 8.1. Хронология и фактический механизм

Препринт [Harness²](https://arxiv.org/abs/2610.14224) подан **2026-10-09**. Его нельзя назвать практикой, доказанной к сентябрю. На ноябрьском срезе upstream — исследовательский framework с Python `>=3.12,<3.14`, POSIX classifier, OpenCode/Codex substrates, benchmark adapters JobBench/LAB/WorkBuddy. Linux — документированный host для бенчмарков. Native Windows production-поддержка не доказана. [Package manifest](https://github.com/google-research/harness2/blob/6868817518876de8fd170c6a8354daca273b6191/pyproject.toml), [setup](https://github.com/google-research/harness2/blob/6868817518876de8fd170c6a8354daca273b6191/docs/SETUP.md).

Два уровня: task-level Propose → Probe → Compose меняет harness текущей задачи; persistent per-domain library сохраняет принятый harness и lessons для последующих задач. Модельные веса не меняются. Восемь редактируемых компонентов — prompt, guardrails, memory, tool guidance, subagents, skills, scripts, plugins; конкретная поверхность и materialisation различаются у OpenCode и Codex. Это не один переносимый TS plugin и не готовый DSH SDK. Проверено в [`substrate/base.py`](https://github.com/google-research/harness2/blob/6868817518876de8fd170c6a8354daca273b6191/harness2/substrate/base.py), [`opencode.py`](https://github.com/google-research/harness2/blob/6868817518876de8fd170c6a8354daca273b6191/harness2/substrate/opencode.py), [`codex.py`](https://github.com/google-research/harness2/blob/6868817518876de8fd170c6a8354daca273b6191/harness2/substrate/codex.py).

В проверенном [`recursion.py`](https://github.com/google-research/harness2/blob/6868817518876de8fd170c6a8354daca273b6191/harness2/core/recursion.py) обе схемы при полном успешном проходе требуют порядка **4k executor rollouts**: k reference + 2k INV/DOM probes + k composition executions; дополнительно **3k editing/composition stages**, selection/reflection и возможный retry невалидного proposal. Следовательно, `k=1` — не «один дополнительный вызов модели». Полная стоимость определяется числом внутренних turns, длиной контекста, judge calls и повторами. Внутри proposer channel defaults есть 120 steps/3600 s — переносить их в production-профиль MyWork автоматически нельзя.

### 8.2. Ограничения, важные для принятия

1. **Нельзя принять «лучший из плохих» за улучшение.** В [`selection.py:93`](https://github.com/google-research/harness2/blob/6868817518876de8fd170c6a8354daca273b6191/harness2/core/selection.py#L93) selection_pool намеренно исключает base, выбирая только финальные compositions. Для production adoption MyWork обязан иметь **keep baseline / reject all** независимо от опубликованной benchmark convention.
2. **Ground-truth-free refinement не отменяет проверку.** Contrastive evidence полезно для кандидата; окончательное принятие в code domain остаётся за deterministic tests, independent review и held-out eval.
3. **Сеть и sandbox не безопасны по умолчанию.** Upstream предупреждает про unrestricted executor network и Codex sandbox disabled; отмечен случай чтения публичного rubric. Для корректного эксперимента нужны внешние egress controls и отделение grading secrets. [Experiments](https://github.com/google-research/harness2/blob/6868817518876de8fd170c6a8354daca273b6191/docs/EXPERIMENTS.md).
4. **Файлы опыта не являются доверенной MyWork memory.** `Library.add` требует cue/lesson/evidence и проверяет grader-verdict leakage, но это не независимая верификация корректности урока. Импортировать как candidate с provenance, quarantine и областью применимости.
5. **`guardrails.md` — редактируемый текст, не authority безопасности.** Настоящий permission/auth/budget/CAS должен жить вне оптимизируемой поверхности. Не разрешать перенос arbitrary scripts/plugins без отдельной проверки кода и изоляции.
6. **CLI несовместимы по умолчанию.** Upstream фиксирует checkout OpenCode и запускает его через Bun; установленный `opencode2` v2.2.5 имеет другой contract (`provider/model#variant`). Успешный research через наш CLI не доказывает совместимость upstream executor. Нужен adapter conformance.
7. **Лицензии независимы.** Upstream Apache-2.0 допускает использование при соблюдении notices; benchmarks/third_party/datasets имеют свои лицензии. Не включать benchmark corpora и community-plugin код в tarball автоматически. Юридическая экспертиза всех наборов этой кампанией не проводилась.

### 8.3. Реальные сторонние реализации: независимая проверка

Таблица отличает **исполняющий код**, **конвертер**, **реализацию похожего метода** и **доказанную эксплуатационную готовность**. Ни один сторонний пакет этой кампанией не устанавливался и не запускался; перечисленные tests/CI — наличие файлов/заявления авторов, не наш PASS. SHA — срезы, а не плавающий `main`.

| Проект / pin / лицензия | Что реально найдено | Что взять и что не считать доказанным |
|---|---|---|
| [alt-coder/dsh-harness2](https://github.com/alt-coder/dsh-harness2/tree/4b4ee5c8e9f00d4f17e0cfb3038db50cc63975c6), 2026-10-22, Apache-2.0 | `pyproject.toml` прямо зависит от upstream `1cfe254e8d25b15f37048c3730134686abe60335`; `harness2_dsh/adapter.py` импортирует core.spec/tree и реализует DshAdapter; headless DSH rollouts | Самый прямой пример сохранения upstream метода и отдельного host adapter. Pin старее проверенного upstream; rc.5/Windows/usage/recovery не подтверждены. |
| [xisnn/harness2-dsh](https://github.com/xisnn/harness2-dsh/tree/56e77dccbb33d51ba1063eb5ae8c87fcd74771aa), 2026-10-22, Apache-2.0 | `src/harness2_dsh/convert.py` преобразует дерево в installable DSH preset bundle; skills/scripts/subagents mapping; `plugin/*.ts` явно не конвертирует | Хороший образец **offline artifact import**, без второй runtime системы. Это конвертер, не весь PPC и не автоматическое принятие безопасного harness. |
| [JF3Env/opencode-harness2](https://github.com/JF3Env/opencode-harness2/tree/5e546087cf0041f0802f8fccbb1708f1fc81db26), 2026-10-23, Apache-2.0 | `src/index.ts:31/66` связывает Controller.start; `controller.ts:93` вызывает Python runBridge; bridge.ts содержит bounded NDJSON IPC; runner владеет отдельными сессиями | README «foundation only» противоречит уже имеющемуся пути исполнения и live-pilot записи. **Не утверждать, что цикла нет.** Взять opt-in, worker cwd verification, limits, curated memory; unload отменяет run, это ограничение. Независимый E2E не выполнялся. |
| [Xnmk029/dsh-plugin-harness2](https://github.com/Xnmk029/dsh-plugin-harness2/tree/8f5e1ba8e104864dc4c013cc4bbfbc7d35039168), 2026-10-19, MIT | Cordis sections/recorder/guard + Python DshSubstrate/PPC skeleton; dry-run, live opt-in | Полезен mapping/trace seam. Авторы отделяют dry-run от credentialed model acceptance; не считать полный рабочий PPC доказанным. |
| [Asiu-x/dsh-harness2](https://github.com/Asiu-x/dsh-harness2/tree/bd9dfd077a0e6607197000c3f8706d1efe1cf257), 2026-10-28, Apache-2.0 | Нативный DSH PPC и per-domain library, tools/prompt adoption; tests/orchestration, surface, workspace, trajectory | README указывает тестирование на старом DSH `0.1.5-rc.1`; в manifest есть Node >=20, но нет доказанного exact rc.5 compatibility gate. Взять scopes/траектории как образец, прямое включение без conformance отклонено. Не смешивать с одноимёнными marketplace-плагинами других авторов. |
| [HeliosLz/harness2-recursion](https://github.com/HeliosLz/harness2-recursion/tree/4c8c9589090de64729042786aff665a017f1657f), 2026-10-21, MIT | TS task/meta plugins; в README исторический Stage-0 P0: NULL/adversarial accepted 20/20; **ниже уже описаны Gate-v4 admission, Gate-B offline certification, quarantine и Round-6**; код admissibility.ts/evaluation-verify.ts существует | Учесть separation admission/certification и negative controls. Неверно называть старый P0 текущим неизменённым состоянием. `providerClass` остаётся self-declared; заявленные live результаты не перепроверены. |
| [tang19-chao/dsh-plugin-evo-harness](https://github.com/tang19-chao/dsh-plugin-evo-harness/tree/fa1f2113861710f7fb2718fe91adc28b2354c770), 2026-11-02, Apache-2.0 | TS/Cordis seams, eight-surfaces.ts, trajectory collectors, Dream-RSI/memory bridge | Донор идей scopes/trajectory. Это большая native reimplementation, не drop-in upstream и не основание дублировать MyWork control plane. |
| [wzn1118/harness2-codex](https://github.com/wzn1118/harness2-codex/tree/6d5b937b6590b46b8e7643ed4167b593b28618ab), 2026-10-23, Apache-2.0 | Codex plugin/MCP, vendored upstream core, isolated validation/human-gated adoption; test sources/CI | Полезен artifact review/adoption. Vendor divergence и Linux restrictions требуют отдельного сопровождения; число тестов в README не наша верификация. |
| [3ae3ae/harness2-cli](https://github.com/3ae3ae/harness2-cli/tree/0c811344a4edfe34960b2fc8f286369d7e81fb27), 2026-10-19, Apache-2.0, **fork=true** | Собственные задачи/command executor, layered TOML/JSON CLI, вынесенные benchmark plugins, финальный project harness для review/apply | Содержательный fork существует: заключение «все форки — зеркала» неверно. Ближе к offline optimization своих задач, но не переносить ownership/config в core MyWork. |

Дополнительные найденные направления: pi/omp extensions, workbench UI, OpenClaw discussions. Их конкретный runtime здесь не проверен, в рекомендуемую зависимость они не включены. Поиск OpenClaw с нулём repository hits — ограниченный отрицательный результат; это не доказательство отсутствия интеграций вообще. Marketplace labels, stars, GitHub forks и статьи-обзоры не являются доказательством корректной интеграции.

### 8.4. Выбор способа включения

| Вариант | Fidelity / риск / стоимость | Выбор |
|---|---|---|
| Поставить community PPC plugin внутрь рабочего DSH | Быстрый старт; конкурирующие session/memory/budget hooks и несовместимые pins | Не выбран для production. Допускается отдельная экспериментальная копия. |
| Вызвать pinned upstream как изолированный offline runner, затем импортировать кандидат | Сохраняет метод и сравнительную базу; требует Linux/Python и adapter contract | **Выбран для исследования T21.** Ни доступа к live DB, ни права применять изменения. |
| Взять конвертер дерева→DSH preset | Простая доставка проверенного результата; сам по себе не доказывает пользу/безопасность | **Выбран как образец T22**, реализация минимального validated importer внутри существующих boundaries. |
| Переписать полный PPC на TS | Лучший native control, но цена поддержки метода/validators/selection и риск повторить исторические ошибки | Только после положительного эксперимента и доказанного препятствия внешнего runner. Сейчас отложено. |
| Небольшой native learner без полной рекурсии | Укладывается в Q-24…26 и существующий planner/proposal carrier | **Выбран для production T18:** кандидат по evidence, затем offline certification. Его нельзя называть точной реализацией Harness². |

Рекомендуемая граница: `completed attempt evidence → redacted export → isolated optimization/eval → candidate bundle → validated proposal → offline/shadow/canary → revision promotion`. Стратегия и memory provenance изменяемы; role contract, authority, permission, gate definitions, budgets и release policy оптимизатору недоступны.

## 9. План исполнения: минимальные законченные задачи

Все задачи наследуют ограничения §10. Нумерация T — новая очередь, а B/Q — traceability. У каждой есть тестируемый deliverable; шаги писать как Red → минимальная правка → Green → review → evidence/commit. Файлы с отметкой **Create** — предлагаемые места: перед созданием искать эквивалентный существующий owner и расширять его, если это проще. Dependencies ниже обязательны для полного acceptance задачи; DAG §11 показывает эквивалентное транзитивное сокращение. Подготовку независимой части можно начать раньше, не объявляя всю задачу закрытой.

### T01. Перебазировать карту готовности и воспроизвести baseline

**Приоритет:** P0; **зависимости:** нет; **покрывает:** S5-12, B-01, Q-47.
**Files:** текущий документ, `.work/plan-v0.3/README.md`; существующие scripts/check-plan-citations.mjs, ledger-sync.mjs, verify-dsh-compatibility.mjs — использовать без переписывания.

- [ ] Зафиксировать HEAD/platform SHA, Node/SQLite/Beads versions, status до запуска; не смешивать чужую `.claude/` с изменениями.
- [ ] Выполнить `corepack pnpm run check`, отдельно compatibility against exact target; записать failures/skips/exit и scope.
- [ ] Сверить B/Q таблицу с конкретными exports/callers/tests; перемещать в Done только с proof.
**Deliverable:** воспроизводимая база и readiness matrix. **Риск:** локальный PASS не заменяет CI на всех заявленных безопасных runtime, GUI и чистый mount.

### T02. Сохранить незавершённые board operations при retention

**Приоритет:** P1 до новых команд; **зависимости:** T01; **покрывает:** S5-01, B-14, Q-40.
**Modify:** `packages/controller/src/board-store.ts` (`pruneOperations`), при необходимости board-commands.ts; **Test:** `tests/board-recovery.test.mjs`, `tests/storage/board-migration.test.mjs`.
**Interface:** сохранить `pruneOperations(before: number): number`; отличать unresolved pending от terminal outcome по текущей записи; не вводить второй журнал.

- [ ] Перенести сценарий первого probe в failing regression: pending/reason живы после retention и рестарта; идентичный replay завершает placement, graph.transition выполнен один раз.
- [ ] Terminal rows older-than удаляются; ровно cutoff остаётся; запись со спорным/повреждённым статусом не удаляется молча.
- [ ] Исправить terminal-only pruning; pending, который давно не разрешается, попадает в doctor/recovery queue с явным решением оператора.
**Run:** `node scripts/run-tests.mjs tests/board-recovery.test.mjs tests/storage/board-migration.test.mjs`. **Acceptance:** все regressions PASS, reason и operation identity не теряются.

### T03. Ограничить полный board read и не публиковать поздние результаты

**Приоритет:** P1; **зависимости:** T01; **покрывает:** S5-02, B-13…16.
**Modify:** board-read.ts, board-commands.ts, BoardTimers/host config и fixtures; **Test:** board-read.test.mjs, board-recovery.test.mjs, board-events.test.mjs.
**Interface:** сохранить BoardReadService.snapshot/fresh/refresh; deadline относится к read cycle целиком, а не только graph.get/transition. Начальный read budget P — **30000 ms**, явное validated поле конфигурации с меньшим override в тестах; в timer seam добавить timeout/clearTimeout (сейчас есть только interval). Для команды общий абсолютный deadline начинается до fresh(), охватывает очередь/read/get/transition и не продлевается на каждом await. T11 может уточнить значение, но не блокирует исправление.

- [ ] Зависшие list, ready/blocked и facts завершают read ограниченно; следующая команда не застревает за старым Promise.
- [ ] Старый read, завершившийся после timeout/stop/нового read generation, не меняет snapshot/revisions и не исполняет tidy/save.
- [ ] Неполный/timeout read не удаляет placements; последний хороший snapshot показывается как stale/degraded.
- [ ] Отмена наблюдения не объявляется отменой внешней записи; для timeout transition остаётся `stateUnknown` и pending reconciliation.
- [ ] Один просроченный upstream read не порождает неограниченный ряд orphaned list/facts calls. Пока adapter не подтвердил остановку/завершение, выдавать stale/degraded с ограниченным retry/backoff; новый read только в пределах явного concurrency cap. Adapter timeout/AbortSignal использовать, где поддерживается.
**Acceptance:** deterministic timer tests без случайных sleeps; зависание каждого await и очередь нескольких commands укладываются в absolute deadline; отсутствие unhandled rejection и утечки listener/timer. Late read не делает tidy/save даже после следующего поколения. Таймер освобождает ожидание, а не доказывает прекращение внешней работы.

### T04. Входной rc.5 compatibility gate и SQLite safety

**Приоритет:** P0 для принятия target; **зависимости:** T01; **покрывает:** S5-03/07, Q-31/34/35/45/46.
**Modify:** `packages/storage/src/sql.ts`, controller diagnostics, root/package engines и `.github/workflows/ci.yml` согласованно; **Test:** storage tests + verify-dsh-compatibility existing suite.

- [ ] Отдельно прочитать `process.versions.sqlite`/`SELECT sqlite_version()` в каждом поддерживаемом runtime, зафиксировать actual source ID где доступен.
- [ ] Для production выбрать проверенный Node24.22.1 сейчас. Node22.19.0 остаётся исторической совместимостью, но не accepted production; заменить CI pin на проверенный patched Node22 LTS перед возвращением его в production support.
- [ ] Safety predicate принимает patched SQLite >=3.51.3 и документированные backports веток; тестирует 3.50.4 reject, 3.50.7/3.44.6 accept. Не делать lexicographic version comparison.
- [ ] Engines, CI, release profile и doctor сообщают одну production policy: Node24.22.1 — закреплённый release runtime; небезопасный Node22 не остаётся зелёным production job. Обновлённую ветку22 вернуть только с exact patch + измеренной SQLite + PASS; до этого negative compatibility job доказывает отказ. Версии выше pinned не объявлять автоматически испытанными.
- [ ] Локально выполнить exact-target compatibility, package build/smoke, SQLite migration/backup/restore на изолированной копии. Сохранить runtime/package/source fingerprint для последующих стадий.
**Acceptance:** безопасный воспроизводимый build/runtime foundation без launcher switch. Эта задача **не требует** будущего T05 pipeline или полного GUI/LAN/locale acceptance. Оставшиеся 64 locale drift, remote warning, target plugins и completed canary принадлежат T19. Так устранена скрытая зависимость T04 → T05 → T04.

### T05. Подключить поддерживаемую production composition

**Приоритет:** P0; **зависимости:** T04, T06, T07; **покрывает:** S5-04/07/13…16, E integration, Q-01/27…30.
**Modify:** `controller/src/{index,app,team-state,admission-routing,attempt-launch,attempt-run,dsh-session,budget-meter,review-launch,integration}.ts`, execution worker/review/integrator, contracts/config/authority/runtime contracts и exports; **Create:** `controller/src/production-composition.ts` только для отсутствующего binding, минимальный reviewer consumer; **Test:** production-composition, runtime terminal mapping, model-budget guards, review dispatch/continuation + расширить stage4-gate.
**Consumes:** нынешние AttemptRunPort, AttemptContextPort, worktree/git ports, ReviewEvidencePort, IntegrationAttentionWriter, TokenMeterPort, gatePolicies и declared team/workspace config. **Produces:** один набор MyWorkApplicationOptions для `apply()` и resident entry, без новой DB/lease системы.

Исполнять четырьмя отдельными проверяемыми срезами; один большой wiring commit не является acceptance.

- [ ] **T05-A — declarations и binding.** Validated setup/application command записывает canonical workspace/repository, roster/roles/blueprints, policy и revision через trusted authority/CAS, не прямой SQL и не editor YAML. Actual catalog model/variant обязателен. Configuration revision и mutable usage раздельны; изменение usage не меняет frozen role/workflow policy. Закрыть disposition R-55 (§7.3). Bind isolation/context/review evidence/attention/token-meter; missing required seam → admission disarmed с reason, read-only UI работает. Проверить unload/reload через resolve-per-call.
- [ ] **T05-B — причина окончания.** Расширить runtime status typed terminal observation, привязанным к текущему run/request/turn boundary. Host `turn/end.reason.kind`: completed/max-tokens/aborted/error классифицируются явно; idle/inbox-empty сами по себе не success. Разделить report discriminants `terminal | waiting-human | state-unknown`: только terminal содержит прежний completed/failed/cancelled outcome и проходит finishRun/afterSettle. Unknown/нечитаемая причина → needs-attention/recovery без terminal settlement, release и review; обычный отказ status нельзя передавать через старый refuse(), который terminalizes attempt. Max-tokens/error после подтверждённого конца → failed по policy. Старый успешный turn не маскирует ошибку нового. Raw session body не открывать всей controller projection. Все callers/outcome maps/events меняются вместе с портом.
- [ ] **T05-C — каждый model request и usage.** Подключить реальные documented Host waterfall hooks `agent/pre-step`/`agent/request` до provider и `session/event` для фактического usage; listener вызывает next(), если разрешил. Scope hooks только к MyWork sessions и lifecycle disposer. Вызвать stepBudget/admission + atomic reservation scoped ledgers перед запросом, chargeConsumption/settlement по факту завершения; reviewer/learner/optimizer/retries не обходят лимит. Если provider retry не виден отдельным request, резервировать весь retry envelope или ограничить retry policy. Погашение reservation, crash recovery и dedup usage должны быть durable; ключ включает session/run/turn/step/request identity. Суммирование cumulative TokenMeter при каждом poll запрещено.
  - [x] **Кодовый остаток по спецификации 27:** cache charge / wall-time accounting / provider FIFO / task-budget projection; full gate и independent review пройдены. [Отчёт](evidence/t05c-accounting-lifecycle-2026-11-07/REPORT.md). Общая поставочная acceptance T05 ниже остаётся отдельной.
- [ ] **T05-C — точные величины.** Различать input/output/cache billable usage, текущую context pressure/output reserve, wall time, provider concurrency и USD estimate. Одно место хранит authoritative usage, прежние scoped ledgers — transactionally updated projection, не второй независимый budget counter. Неизвестная цена блокирует запуск, если объявлен обязательный USD ceiling; не выдумывать цену при наличии только token/time policy. Actual meter availability и guard status видны в doctor.
- [ ] **T05-D — автономное продолжение.** Worker admission идёт через существующую ClaimSaga; review admission — через ReviewQueue.claimReview и отдельный read-only reviewer scope. ReviewEvidencePort.assemble не является reviewer: runner получает bound evidence/head, выполняет независимый model review, валидирует структурированный verdict и вызывает rule из доверенного adapter. Worker text не подменяет verdict/actor; reviewer иной identity, без integration write permission. Gates/test evidence проверяет trusted runner, модель не объявляет их PASS своим текстом; исходники reviewer не меняет, временные файлы проверок изолированы. Reject → retry/rework по policy, approve → существующие integrate/finalize. Integration human gate создаёт T07 decision; answer продолжает ту же интеграционную операцию. Каждый переход имеет durable identity/reconciliation; crash между verdict, merge и finalize не даёт повторного merge или lost continuation. Новую очередь/engine не вводить, если достаточно существующих review/outbox/jobs.
- [ ] **Проверка поставки.** На установленном tarball structural gates `attempts.missing=[]`, `reviewPath.composed`, `integration.composed`, затем real graph+worktree+production SQLite с deterministic fake model: worker → independent reviewer reject → новая попытка → approve → integration gate/разрешённое решение → done. Тест подаёт только setup/task/operator actions и fake model outputs; прямые вызовы тестом внутренних stage методов запрещены. Checkpoint restart между каждым критическим переходом; duplicate observe/adopt = zero creates/prompts/rewrites. Prompt для **нового** ответа T08 допустим один раз и не смешивается с adoption. Changed preset/model/permission/cwd → refusal; provider reservation release ровно один раз после подтверждённого конца вызова.
**Acceptance:** каждый из T05-A…D имеет отдельный trace/evidence и отрицательный контроль; полный путь запускается из опубликованного локального пакета/профиля. Реальный credentialed completed canary — T19 по прежним ограничениям migration ledger, не prerequisite для написания этого среза.

### T06. Замкнуть context/skills/durable memory

**Приоритет:** P1, foundation для T05/T18; **зависимости:** T04; **покрывает:** Q-01…07/39, S5-06/13.
**Modify:** attempt-context.ts, execution worker/context port, `core/src/{context,memory,skill}.ts`, `memory-native/src/index.ts`, package manifests/controller bundling; **Create:** `memory-native/src/sqlite.ts`, `memory-native/src/schema.ts` с migration factory; **Test:** memory-durability, attempt-context, worker payload/recovery suites.

- [ ] По существующим портам подключить task/workspace/skills/memory discovery; mandatory sources и policy не становятся optional из-за ошибки provider.
- [ ] SQLite provider реализует MemoryProviderPort с текущей семантикой retain/recall/resolve/reflect и immutable record content; route-scoped ID source переживает restart.
- [ ] DDL memory records принадлежит memory-native/schema.ts; controller allocator регистрирует factory с неизменяемым новым allocation. Memory-native использует текущий storage executor обычной runtime dependency, controller bundle включает его как существующие helper packages; отдельная Cordis plugin row для helper не нужна. Ephemeral Map остаётся явным test/opt-in режимом. Package/export/bundle boundary tests проверяют установку tarball без доступа к workspace исходникам.
- [ ] Все записи идут через MemoryFabric, trust/provenance/supersede/conflict сохраняются; foreign workspace, poisoned lesson, expired record и oversized body не попадают в active context.
- [ ] Frozen snapshot хранит разрешимые content refs/hashes, selected versions, byte/token accounting. Материализация → canonical bounded render → model payload делаются единым путём: worker получает содержимое, а не только artifactRef. Записать rendered payload hash/refs в session-visible evidence по Host правилу model-visible ⟺ logged. Не добавлять второй раз те же instructions/skills через Host preset; определить owner каждого context block.
- [ ] Resume/adoption загружает первоначальный artifact/bytes и проверяет hash; не вызывает discovery/materialize заново под прежним attempt ID. Удаление необходимого artifact → typed recovery refusal, не fallback к текущей памяти. Новый ответ человека — отдельное continuation input с decision ref, исходный frozen snapshot не переписывается.
- [ ] task/role/blueprint/strategy/workflow/config revisions разрешаются из реальных declarations; optional FrozenRevisions не заполняются фиктивным 0. Проверить eviction текущего decision-pin cache (64), restart registries/window ordinal и timestamp changes: прежние pins восстанавливаются из artifact, новый durable index добавляется только при доказанной нехватке artifact metadata.
**Acceptance:** fake provider captures raw model request с уникальным sentinel выбранного context item; sentinel не только в audit artifact. Он неизменен после смены provider contents, >64 новых materializations и cold restart. Foreign item исключён, mandatory UTF-8 overflow и unavailable mandatory provider дают refusal. Явно отключённая optional memory допускается policy; сбой включённого обязательного source не маскируется пустым ответом.

### T07. Durable HumanDecision как application primitive

**Приоритет:** P1; **зависимости:** T04; **покрывает:** Q-09…16/19/40/41, S5-05/17.
**Create:** `contracts/src/human-decision.ts`, `core/src/human-decision.ts`, `controller/src/human-decision-store.ts` и allocated migration factory; **Modify:** catalogs/exports, authority commands, attempt/resource state contracts, core transitions, schema readers/CHECK migrations, stall/reconcile fixtures; **Test:** human-decision/domain/store/yield-state tests. T07 создаёт primitive и контракты, T08 — реальный runtime yield/delivery.
**Interfaces P:** `requestDecision(request, meta)` создаёт pending с task/attempt/head/config bindings; `decideDecision({decisionId, expectedRevision, controllerEpoch, answer}, trustedActor, meta)` возвращает stored result или typed refusal. Actor передаёт server adapter из подтверждённого principal (§7.4), пользовательское поле actor не авторизует операцию. Catalog HumanGate сохраняет прежний смысл категории; schema решения использует ADR-034 поля gate/deadlineAt/answeredBy, а не новый конкурирующий vocabulary.

- [ ] Lifecycle ADR-034: `pending → answered | expired | cancelled`, остальные состояния terminal. Supersede оформляется cancelled + reason/replacement decisionId; состояние decided/superseded не добавлять. Answer choices закрыты, reason policy и deadline boundary (now >= deadlineAt) явные. Старый ответ не исполняет заменённое решение.
- [ ] Q-14 порядок: auth/workspace scope → lookup operationId + body digest → replay stored result → проверка текущего state → revision/epoch/head/deadline для новой операции. Уже принятый ответ после потерянного HTTP response replay возвращает успех даже при новом leader/revision; другой body под тем же key — конфликт. Другой operationId для отвеченного gate получает already-answered с winner ref, не повторную доставку.
- [ ] Request/answer/audit/outbox выполняются в одной локальной транзакции; unresolved decisions retention не удаляет.
- [ ] `gate.asked`, `gate.decided`, override audit содержит actor/correlation/bindings. Nonterminal suspension контракт §7.4 охватывает AttemptState/ResourceState/run-report discriminants, state catalogs/exhaustive switches, store migrations, retention, active-task uniqueness и lease policy, включая waiting-human → timed-out при expiry. Новые checkpoint fields получают schema/version и безопасного reader, начальный immutable snapshot/checkpoint не перезаписывается. Ни один consumer не принимает новый enum за terminal success. ADR-034 получает additive amendment при реализации, история не переписывается.
**Acceptance:** competing answer/expire/cancel имеют одного победителя; replay после restart/epoch change, stale/foreign/self-approval и forged actor проверены. Single-owner attribution честно описана. Открытое решение и suspended attempt восстанавливаются согласованно; integration-only gate не оживляет terminal worker.

### T08. B-37: resolve-attention, stop-and-cancel и доставка ответа

**Приоритет:** P1; **зависимости:** T02, T03, T05; **покрывает:** B-37/Q-13…19/41, S5-16/17.
**Modify:** contracts/api/catalogs, core task/authority rules, controller application commands/web-routes, execution worker/control/scheduler/bindings/reconcile, web moves/locales/detail controls; **Create:** operator-commands, decision-delivery, human-wait lifecycle, integration-cancel/recovery race tests.
**Interfaces P:** application commands `task.resolve-attention`, `task.stop-and-cancel`; HTTP/CLI/UI — адаптеры одного handler, не разные реализации.

- [ ] Для каждой NeedsAttentionReason определить разрешённые действия и требуемые доказательства. UI получает capabilities сервера, не вычисляет permission по названию полосы.
- [ ] Stop закрывает admission **этой задачи**, сохраняет intent, вызывает реальный owner.stop с отдельным cleanup signal и ограниченным timeout (уже aborted observation signal не использовать). Дождаться подтверждённого terminal owner state и отсутствия активных tools/внешних effect boundaries, затем settle/revoke/release по разрешённому переходу. Timeout/unknown → pending recovery, capacity/владение не освобождаются как будто процесс умер. Общий scheduler без причины не останавливать.
- [ ] Для executing/assigned нет прямого task → cancelled: подтверждённый stop → существующая saga/легальный переход через ready либо needs-attention → cancelled с сохранённым command intent. Для awaiting-review/reviewing/approved применять разрешённый cancel и закрыть review/gate. Terminal done/cancelled/superseded возвращает already-terminal, историю не переписывает.
- [ ] Integrating — отдельная граница: до Git commit можно остановить на подтверждённом barrier; после возможного commit сначала reconcile actual repository head и integration journal. Прямого integrating → cancelled нет. Commit уже завершён → finish фактический итог/already-completed; неопределённый эффект → needs-attention с manifest. Автоматический rollback/revert не часть stop; forward compensation — отдельная подтверждённая операция. Epoch в локальной БД не отменяет уже запущенный внешний Git/Beads process.
- [ ] Для последующего выхода integration из needs-attention нужен узкий `resume-integration` command: current task revision/epoch, exact integration record/base/head, свежий допустимый HumanDecision/approval и reconciliation определяют следующий шаг. Добавить evidence-bound recovery переход needs-attention → integrating в core/authority, недоступный общему board move/worker. Если journal доказывает уже совершённый commit, выполнить только finalize; неизвестный/чужой head не merge/revert автоматически. Ранее принятый verdict по другому head не восстанавливается. Тестировать отказ при отсутствии каждого binding; прямой needs-attention → done не вводить.
- [ ] На request gate сохранить checkpoint → nonterminal waiting-human → освободить turn/pool/LLM/heavy capacity, сохранив activeAttempt/task uniqueness (§7.4). Scheduler reservations/projection должны видеть durable wait после потери in-memory activeAttemptIds. Deadline, restart и смена leader не запускают reviewer и не повторяют worker автоматически.
- [ ] Answer transaction пишет outbox stable delivery key. Живой открытый turn — steer, idle та же session — queue; status берётся из поддерживаемого Host seam. Перед доставкой reacquire capacity и проверить scope/lease/head; delivery acknowledgement означает accepted/queued, completion проверяется отдельно. Восстановление observation/adoption не вызывает prompt; **новый** answer вызывает ровно один логический continuation prompt. Потерянный ack: reconcile Host requestId до повтора. Если Host не гарантирует dedup после restart, exactly-once не обещать — unknown/attention вместо слепого resend. Умершая session — явный retry/recovery с новым attempt и provenance, не скрытый create-on-resume.
- [ ] API: fence, application/json, payload/operationId limits, expectedRevision, replay/conflict. Browser: reason, подтверждённый результат, focus return, объяснение unknown.
**Acceptance:** duplicate click, lost response, restart до/после stop/decide/delivery ack, wait > lease interval, cancel vs reviewer/merge и late completion проверены отдельно. Abort observation из probe §2.3 сам по себе не считается stop PASS. Не обходить deny-only auto-review; worker не одобряет собственную работу.

### T09. Work types и критерии завершения

**Приоритет:** P1 для честного done; **зависимости:** T05, T08; **покрывает:** Q-20…23.
**Create:** `contracts/src/worktype.ts`, `core/src/finish-criteria.ts`, `tests/work-finish.test.mjs`; **Modify:** execution integration/finalize and artifact catalogs.

- [ ] Реализовать ровно шесть типов ADR028: `code`, `research`, `analysis`, `document`, `manual`, `non-git-ops`. `code`: diff/test-report, build/test/boundary, git-merge, humanAcceptance=on-integration; research/analysis/document: соответствующий report/verdict/design-doc и проверки citations/provenance/structure, artifact-publish, humanAcceptance=always; manual: manual-receipt/checklist, manual-receipt integrator, always; non-git-ops: command-receipt, integration=none, always. Приёмка нужна всем шести типам, но в разный момент; историческое «4 из 6» не повторять.
- [ ] `done` требует проверенных FinishCriteria, а не только завершения LLM turn. Code сохраняет gates/approval привязанные к интегрированному head.
- [ ] WorkType выбирает execution/integration plan **до** prepare worktree и Git gates. Research/document/manual/non-git-ops не обязаны проходить code isolation path; repository use разрешается их policy, но фиктивный Git commit не нужен. Non-Git integrators публикуют immutable versioned artifact/receipt с CAS и replay identity; integration=none не означает отсутствие FinishCriteria/human acceptance. Non-git-ops не получает общий unrestricted shell executor.
- [ ] Для раннего code milestone допускается закончить code-specific FinishCriteria и скрыть остальные типы из runnable capabilities. Это частичный T09; полный T09 и весь Q-20…23 закрываются только шестью реальными paths из ADR028.
**Acceptance:** missing artifact, stale approval, неверный actor и неподходящий integration mode дают typed refusal; каждый из шести типов проходит свой headless E2E с реальными artifacts и human receipt. Не рекламировать частичный milestone как полную operational acceptance.

### T10. Детали, evidence и живые session links

**Приоритет:** P1; **зависимости:** T05, T08; **покрывает:** B-09/B-36, Q-08.
**Modify:** board facts/read projection, instance-binding/liveness read side, web view/locales; **Test:** board-snapshot, web-view, session-link suites; **Create:** `tests/board-facts.test.mjs` при отсутствии подходящего существующего файла.

- [ ] Batch прочитать current attempt/count/review/attention/pending decision/artifact refs; authority остаётся за их store, не board_placement.
- [ ] SessionLink.active происходит от exact binding/liveness. Открытие сессии через supported Host navigation; удалённая/чужая/terminal session не превращается в невалидный URL.
- [ ] Detail panel показывает текущее состояние, откуда взялись сведения, refusal/recovery reason, последние evidence и разрешённые команды; большие тела загружает по запросу с auth/redaction.
**Уже принято владельцем 2026-11-04:** существующий inspector является единственной панелью деталей; шесть видимых колонок и responsive поведение определены в §1.1. Расширять его facts/evidence/session links, не возвращать старую inline-реализацию и не создавать второй inspector.

**Acceptance:** прямой переход к карточке, исчезновение/отмена карточки во время панели, stale evidence/head, keyboard close/focus fallback и live→closed смена не ломают UI. После отмены фокус возвращается к «Все статусы»; stale focus `closed` не скрывает текущие задачи.

### T11. Измерить реальные узкие места и исправить только подтверждённые

**Приоритет:** P1/P2; **зависимости:** T02, T03; **покрывает:** B-32, S5-08/09/10/11.
**Modify по результату:** beads adapter batch read, controller board read/store/routes, web rendering; **Create:** `scripts/bench-board.mjs`, `tests/board-backpressure.test.mjs`, deterministic metadata race regression.

- [ ] Отдельные spans: bd process startup, list/get, facts SQL, projection, JSON, transfer, client apply, DOM commit, scroll. Данные 100/500/1000/2000 с описанным распределением body/metadata размеров; cold/warm, Node/SQLite/Beads/browser/device pins, raw samples. Минимум 50 warm observations на конфигурацию для предварительных p50/p95 и 5 cold отдельно; исходные пять projector samples не дают production p95. Память/RSS, detached reads/SSE backlog и browser long tasks измеряются вместе с latency.
- [ ] Сделать list/getMany/cached batch facts только при доказанной N+1 проблеме; нельзя кешировать authority без revision/invalidation.
- [ ] Slow SSE client: при write=false не буферизовать кадры без ограничения. Выбор минимального пути — один latest invalidate до drain с bounded bytes/age; при превышении закрыть stream для resnapshot. Не добавлять durable event replay. Heartbeat/close/dispose очищают очередь; reconnect после пропущенных invalidates получает актуальный snapshot.
- [ ] Проверить stale epoch/projection memo и два readers вокруг lease takeover. Все durable writes имеют осмысленную owner/epoch policy; readonly follower не перезаписывает leadership counters.
- [ ] Метаданные Beads: детерминированный concurrent update test; если CAS не поддерживается, capability false + fail-closed для сильного контракта либо backend extension. `--if-status` не документировать как полную revision CAS.
- [ ] Виртуализацию добавлять, если DOM/browser measurements нарушают бюджет; текущий projector microbenchmark сам по себе её не требует. Предпочтение установленным host/React primitives, новая зависимость только при реальной экономии.
**Цели P:** warm snapshot 2000 после backend read ≤100 ms p95; keyboard/menu feedback ≤100 ms без сети; visual interaction ≤200 ms p95 на описанном стенде; SSE backlog bounded. Feedback означает pending/receipt, не преждевременное подтверждение authority mutation; optimistic UI умеет reconcile/refusal/unknown. До замеров это design targets, после — закреплённый reproducible performance gate с tolerances. Для удалённого bd end-to-end SLO установить отдельно по замеру, не обещать 1 s при текущем poll=4 s.

### T12. Bulk, клавиатура и полная доступность

**Приоритет:** P1/P2; **зависимости:** T08, T10, T11; **покрывает:** B-34/B-35/B-39/B-30a/B-39a.
**Modify:** web view/moves/layout/styles/locales; **Test:** existing web-moves + браузерная acceptance matrix.

- [ ] Multiselect без drag, select-all scope явно видим, bulk ≤ server batch limit; mixed success/refusal/unknown показывается по карточкам, replay сохраняет IDs участников.
- [ ] Single-pointer меню содержит все основные move outcomes; клавиатура и screen reader status announcements не требуют pointer drag.
- [ ] Визуальная/DOM семантика соответствует реальному navigation pattern; focus не исчезает при move/rezone/virtual unmount, card removal имеет fallback.
- [ ] Проверить light/dark/контрастные host themes, reduced motion, 400% zoom/reflow, ru/en, touch, narrow layout и sticky headers. NVDA + поддерживаемый Windows browser минимум; axe — дополнительная проверка, не замена.
**Acceptance:** сохранены прежние live-tested сценарии среза 2; новые сценарии имеют screenshot/interaction evidence и отсутствие keyboard traps.

### T13. Graph/calendar и Idea Bank

**Приоритет:** P2; **зависимости:** T10, T12; **покрывает:** B-38/B-45.
**Modify:** web presentation layer; **Create:** ideas domain/store только если отсутствует нужный носитель, tests/ideas.test.mjs и tests/web-views.test.mjs.

- [ ] Graph/calendar строятся из того же task snapshot/revisions, сообщают stale/degraded; graph cycle/read errors не скрываются.
- [ ] Idea — отдельный draft/idea carrier, без scheduler admission. Convert-to-task создаёт реальную задачу через planner/TaskGraph с provenance и replay-safe sourceId.
- [ ] Timeline остаётся deferred optional scope; календарь не обещает scheduling execution без отдельного соответствующего контракта.
**Acceptance:** одна сущность не дублируется одновременно как идея и runnable task; недостающая дата не выдумывается; UI scales по T11.

### T14. Legacy reader, preview/import и проверяемый откат

**Приоритет:** P1 перед cutover; **зависимости:** T04, T07, T10; **покрывает:** B-17/B-40/B-41/B-44.
**Create:** scoped legacy reader/import service и `tests/legacy-import.test.mjs`; **Modify:** API/UI import wizard.

- [ ] Readonly копия леджера: canonical path/reparse checks, known schema/version, bounded size, source hash; никакой правки источника.
- [ ] Preview → select → commit с durable sourceId и исходной hash revision. Дубликат импорта — replay, изменившийся source — конфликт/новый preview.
- [ ] Сохранить status mapping, reasons, links и порядок; опасные/неизвестные состояния — quarantine с объяснением. Не импортировать «done» как доказанно выполненный run.
- [ ] Падение посреди импорта и повтор после restart не дублируют задачи; rollback работает по import manifest и не удаляет последующие пользовательские изменения.
**Acceptance:** сухой и реальный прогон на копии настоящего леджера с reconciliation counts/hashes; working profile untouched.

### T15. Team/Settings, Role Lab, Activity/Audit

**Приоритет:** P2; **зависимости:** T05, T07, T10; **покрывает:** B-46/B-47.
**Modify:** API/application commands over team-state/core team; web screens; **Test:** team config/revision/authority regressions + UI flows.

- [ ] UI использует declaration writer и authority T05-A, не создаёт второй writer. Редактировать существующие domain records через validation/CAS и новый revision, а не произвольный profile YAML; usage ledger не редактируется формой бюджета и не сбрасывается при изменении policy.
- [ ] Strategy отдельно от contract; Role Lab сохраняет `applyStrategyLearning` boundary. Worker не может менять собственные права/approved strategy.
- [ ] Activity/audit read models фильтруются по workspace/correlation, показывают source/provenance/unknown cost, не раскрывают bodies/secrets автоматически.
**Acceptance:** stale form, duplicate submit, cross-workspace access, plugin unload и redaction проверены; экран не делает скрытую самоконфигурацию профиля.

### T16. Декларативный procedure runtime и его редактор

**Приоритет:** P2 после operator recovery; **зависимости:** T05, T07, T09; **покрывает:** B-48 и прежние workflow gaps.
**Modify:** `contracts/src/workflow.ts` совместимо с существующими plan-mutation contracts, core validation, controller execution binding; **Create:** targeted procedure tests, затем editor.

- [ ] Versioned procedure описывает узлы/рёбра, input/output, allowed state transitions, retry/stop/approval boundaries. Для первой версии выбрать DAG: cycles и dangling refs отвергаются; bounded retry — свойство узла с budget/attempt limit, не произвольная петля. Unsupported capability/schema отвергается до запуска.
- [ ] Замороженная ревизия действует на попытку до конца; изменение процедуры не переписывает выполняющийся run.
- [ ] Исполнение вызывает существующие application stages; editor меняет тот же validated document и показывает dry-run diff.
**Acceptance:** headless procedure без UI проходит reject/resume/cancel; editor round-trip сохраняет semantics; unknown schema/version отказана.

### T17. Doctor, export/import/repair, retention и эксплуатационные метрики

**Приоритет:** P1 для выпуска; **зависимости:** T05, T06, T07, T08, T14; **покрывает:** Q-31/33/39…44.
**Create:** application diagnostic/export/repair services и CLI; **Modify:** existing conformance/retention/audit, не второй framework.

- [ ] Doctor выводит exact runtime/backend versions, SQLite safety, missing seams, schema journal/allocations, lease/epoch, pending/unknown operations, model availability, profile fingerprint drift и quota failures. Работает без LLM и не делает init/repair сам.
- [ ] Evidence export — versioned manifest, hashes, revisions, refs и redacted bodies; unknown cost остаётся unknown. Original hash и redacted export hash различаются явно: hash от исходника нельзя объявлять проверкой изменённого тела. Проверка manifest не доверяет произвольным absolute paths; scanner работает до durable import и перед выдачей export.
- [ ] Import/repair: backup → dry-run diff → explicit commit; неизвестная схема отказана, производные проекции можно пересобрать, authoritative history нельзя молча подменить.
- [ ] Retention отдельно для terminal operations, pending decisions, audit и artifacts; references/legal hold policy удерживают recovery evidence. Export/checkpoint перед необратимой очисткой.
- [ ] Compaction/checkpoint не блокируют request path; проверить возвращаемый busy status, а не объявлять checkpoint success только потому, что exec не бросил.
- [ ] Зафиксировать durability contract SQLite: какие authoritative records должны пережить crash процесса, а какие — power loss. Doctor сообщает actual journal/synchronous/checkpoint режим; FULL для обещанного power-loss durability выбирается явно и измеряется, NORMAL не рекламируется как эквивалент. Coherent backup использует существующий SQLite-aware backup/остановку writers, не копирование одного .db при активном WAL.
**Acceptance:** corrupted artifact/migration ledger/unknown schema/disk-full/locked DB и восстановление из копии; doctor не мутирует рабочий профиль.

### T18. Минимальный learner и promotion по доказательствам

**Приоритет:** P2 после стабильной базовой линии; **зависимости:** T06, T07, T09, T17; **покрывает:** Q-24…26.
**Modify:** planner/src/service.ts/schema carrier, core team strategy revision, durable background jobs; **Create:** fast-role-learner/optimizer-promotion tests.

- [ ] Result = No learning либо candidate с cue/lesson/evidence, scope, trust/conflict, parent revision и observed failure class. Нельзя напрямую записать active memory или strategy.
- [ ] Candidate → offline eval → shadow → bounded canary → stable; reject/rollback доступны. Даже «самый хороший» LLM verdict не пропускает code gates и authority.
- [ ] Stable baseline всегда входит в выбор. Missing/timeout evaluation — unscored/inconclusive, не нулевой успех и не automatic promotion.
- [ ] Job и promotion идемпотентны по content/evaluation identity; restart не даёт двойной promotion; revision rollback не уничтожает историю.
**Acceptance:** identical-hash candidate даёт No learning/keep baseline без новой promotion; baseline может быть уже оптимальным. Adversarial edit, test removal, fake success, stale evidence и cross-domain poisoning отвергнуты; positive controls проходят. Не добавлять новый lease/token/audit store.

### T19. Clean-machine packaging и cutover rehearsal

**Приоритет:** P1; **зависимости:** T04, T05, T08, T12, T14, T17.
**Modify:** scripts/pack.mjs/verify-profile.mjs только при обнаруженной нужде, release documentation; **Test:** shipped packages, actual DSH CLI, изолированные профили.

- [ ] Поставить pinned controller/web и поддерживаемый TaskGraph adapter из сформированных пакетов; не ссылаться на приватный неупакованный workspace package.
- [ ] На чистом/восстановленном DSH_HOME выполнить setup → doctor → task → attempt → review/reject → integrate/done, open decision → restart → answer и import preview/rollback.
- [ ] Закрыть оставшиеся 64 locale drift с происхождением изменений; native remote route posture warning воспроизвести и исправить причину/политику без подавления. Paired/unpaired GUI/LAN, exact target plugins и credentialed worker → SQLite restart → reviewer → integration проверяются по отдельным gates. Старый canary на 100000 tokens сохраняет прежний итог; разрешённый повтор — новый bounded run с прежними counters/учётом и request guard T05-C. Prep-only/запрет повторного paid canary из migration ledger сохраняются до разрешённого шага; при отсутствии разрешения gate остаётся pending, остальные проверки продолжаются.
- [ ] Составить конкретный cutover packet: drain writers/mail, coherent backup бинарников/plugins/SQLite/profile, restore-check, SHA/package registry, preflight и обратный переход целым набором.
**Acceptance:** clean-machine/rehearsal report перечисляет actual tested feature scope, версии и каждый GUI/LAN/plugin/model gate. Технически готовый packet = ready-for-cutover; это не actual production acceptance. Рабочий launcher сохраняется до отдельного разрешённого фактического cutover после гейтов. Для раннего code milestone непоставляемые features явно отключены; полный Stage 5 затем проходит расширенную T20 acceptance.

### T20. Закрыть Stage 5 и operational v0.1

**Приоритет:** release gate; **зависимости:** T13, T15, T16, T18, T19 (транзитивно все T02…T19); **покрывает:** B-43/Q-47.
**Files:** отдельный итоговый acceptance report + ссылка из master/index; текущие task ledgers менять только под реально принятые выполнения.

- [ ] Все 33 board scenarios из B-43 получить с result/evidence/source version; к ним добавить найденные crash/retention/cancellation/slow-reader cases.
- [ ] Различить библиотечный test, fake-model composed E2E, real Host deterministic probe, credentialed completed worker canary, GUI acceptance и remote CI. Ни один уровень не подменяет другой.
- [ ] Проверить release artifacts install/uninstall/reinstall/upgrade/restore, scope boundaries и отсутствие profile drift.
- [ ] Независимый reviewer проверяет изменённый код и evidence; P0/P1 внутри выпускаемого scope закрыты. Исключённая feature получает capability off + явный deferred gate; это суженный milestone, а не полный PASS B/Q. Каждый B-01…B-48 и Q-01…Q-47 сопоставлен конкретному доказательству/ограничению; групповые диапазоны в §6 не заменяют построчный итог.
- [ ] Выпустить два различимых результата: **T20-RC** — все технические gates, clean install/restore и ready-for-cutover; **T20-final** — после отдельно разрешённого переключения и наблюдения реального профиля обновить B-42/production gates фактическими evidence. Если cutover/canary ещё ограничены, писать pending authorization, не PASS и не менять launcher ради закрытия отчёта.
**Acceptance:** воспроизводимая инструкция, immutable manifest принятых версий и rollback; RC tag только после RC gates, stable release/полный Stage5+operational PASS — после final gates. Исторический PASS не переиспользуется как текущий. T21/T22 не являются release dependencies.

### T21. Offline эксперимент Harness² без production adoption

**Приоритет:** P2 research, не блокирует базовый Stage 5; **зависимости:** T05, T06, T17, T18; **покрывает:** проверка применимости Harness² после устойчивой baseline и реализации comparator learner.
**Create:** отдельный experiment harness/manifest в research tooling; core packages не зависят от Python. **Consumes:** redacted task/evidence export. **Produces:** candidate bundles и evaluator report, не MyWork DB writes.

- [ ] Pin upstream SHA и Linux/container dependencies; deterministic demo/adapter contracts без модели → не более двух pilot tasks для проверки стоимости/guard → screening. Paid pilot запускается только в пределах существующего явно заданного token/time/rollout envelope и USD ceiling, если он обязателен. Отсутствие такого envelope оставляет pilot off; исследовательский план не разрешает новые неограниченные расходы.
- [ ] Собственные задачи разнести по exploration/held-out release suites с раздельными libraries; same repo task variants/issue families не должны протечь между частями. Записать dataset/task hashes, model route, variant, effective model revision (или provider-opaque), tools, environment, egress и seeds. Для frozen-transfer eval library фиксируется до held-out. Для task-level PPC на held-out разрешена только внутризадачная адаптация без judge/ground-truth feedback, отдельная library на trial и reset между held-out tasks. Lifelong learning изучается отдельным prequential протоколом; результаты этих режимов не смешиваются.
- [ ] Сравнить base, matched-budget repeated base, minimal native learner и upstream PPC k=1. Так выигрыш не перепутается с увеличением compute.
- [ ] Outcome grades — deterministic code/artifact checks плюс слепой calibrated judge где нужно; scorer изолирован от executor, baseline/reject-all обязательны.
- [ ] Screening 20–30 задач × 2 повторения **на каждый из четырёх arms** — только после оценки pilot и наличия общего бюджета, не статистическое доказательство нескольких процентных пунктов. Для certification размер определить по дисперсии/discordant pairs; paired intervals с кластеризацией task families, raw counts и uncertainty обязательны. Budget-exhausted/timeout/run failures не выбрасываются из знаменателя quality; отдельно показать infrastructure-invalid и чувствительность к их обработке.
- [ ] Расход: proposal/probe/composition/judge/executor/retries/library upkeep + final execution, не только final rollout. Reserve всей группы до запуска; не обещать ≤1.5× baseline для примерно 4k executor rollouts. Отдельно считать amortized benefit: при baselineCost > stableCost точка окупаемости = optimizationCost / (baselineCost − stableCost); при неположительной разнице экономической окупаемости нет. Unknown provider pricing/usage публикуется и обрабатывается policy, не подменяется нулём.
- [ ] Сохранить upstream selection convention для воспроизведения статьи (base исключён), но отдельно показать production policy keep-baseline/reject-all; эти результаты не выдавать за один неизменённый benchmark. Independent scorer не даёт rubric/hidden tests executor/learner; публичные upstream положительные и сторонние self-reports не заменяют этот контроль.
**Acceptance:** польза в quality-per-cost или сохранённое качество при меньшем total cost подтверждена на отдельном наборе; safety negative suite = zero accepted violations. Иначе оставить feature off и сохранить отрицательный результат.

### T22. Validated import улучшенного harness

**Приоритет:** только после положительного T21; **зависимости:** T18, T21.
**Modify:** existing planner proposal/skill/strategy import, не controller lifecycle; **Create:** importer tests с malicious trees и compatibility report.

- [ ] Allowlist сначала **только strategy/prompt guidance/skills data**, parent hashes и обязательные provenance. Никакой прямой конверсии role contract, permissions, budgets, auth, release gates.
- [ ] Дерево проверять на path traversal, reparse/symlink, unknown components, encoding/bytes и source hash. Unknown `plugin/*.ts`/hooks не игнорировать и не исполнять: явный rejected/unsupported report.
- [ ] Отобразить в DSH-native definitions через поддерживаемые preset/skill services; сторонний converter использовать как образец, не доверенную runtime зависимость. Переименование, synthesized skill description и любая потеря/изменение семантики отражаются в source→target manifest/diff и требуют eval кандидата. Guidance/guardrails text — недоверенные советы, не permission enforcement.
- [ ] Dry-run diff → candidate → offline/shadow/canary → stable; apply/rollback имеют CAS/revision/operationId и audit.
**Acceptance:** неудачный import не меняет active profile; старые session/attempt frozen revisions сохраняются; rollback возвращает последнюю stable стратегию без потери evidence.

## 10. Глобальные ограничения и порядок проверки

1. Единственный domain authority и migration allocator; никаких новых lease/outbox/audit/budget/framework копий.
2. Нет записи в рабочий DSH_HOME/launcher, schema downgrade или legacy cutover без отдельного разрешённого шага и restore-checked packet.
3. Все model-backed прогоны отдельно ограничены и учитываются; нынешняя исследовательская кампания не даёт права сбросить предыдущий canary counter.
4. Неизвестное usage/cost/outcome остаётся unknown. Fake/demo/estimated показатели не становятся real usage evidence.
5. Не держать SQLite transaction во время I/O/model call; schema allocations не перенумеровывать, существующие migrations не переписывать.
6. На trust boundaries: validation, auth, workspace scope, exact session identity/effective cwd, byte limits, path containment и redaction обязательны.
7. Сохранять accessibility, host theme/locales и текущие user-approved interaction patterns.
8. Никакого automatic self-approval или оптимизации role security contract. HumanDecision UI не является исключением из authority.
9. Новые source interfaces/names сначала объявить в одном owner package; изменить consumers, exports, fixtures, API/client docs и conformance в той же задаче.
10. Product UI сообщает пользователю результат/причину/действие; технические внутренности доступны в диагностике, не мешают основному flow.

**Review focus:** late success после cancel; потерянный HTTP ответ после успешного commit; новый leader против старого внешнего process; чужой task/session при сходном blueprint; poisoned/oversized imported lesson. Их тесты принадлежат соответственно T08, T02/T07, T05/T11, T05/T10, T06/T22.

**Обязательные сквозные проверки (сверх существующих B/Q):**

| Case | Проверяемый результат | Владелец |
|---|---|---|
| Контекст изменён/вытеснен после start; cold restart | Model payload содержит исходные bytes/hash, повторного materialize нет | T06 |
| Idle после error/max-tokens либо неизвестного terminal turn | Нет success settlement и перехода к review как успешному результату | T05-B |
| Budget достигнут перед новым request; parallel calls; provider retry | Запрещённый call не ушёл, reservation/usage не удвоены после restart | T05-C |
| Reviewer admission/approve без ручного вызова стадий | Независимый verdict exact head/evidence, затем integration gate/finalize | T05-D |
| Pending decision > lease interval и controller restart | Нет второго attempt/ложного stall; capacity освобождена по таблице, ownership сохраняется | T07/T08 |
| Answer commit → потерянный HTTP reply → смена epoch → retry | Stored result replay; одна логическая доставка с подтверждённой dedup semantics | T07/T08 |
| Aborted observation, owner продолжает работу | Cancel pending до подтверждённого stop; нет преждевременного release | T08 |
| Cancel между Git commit и acknowledgement | Reconcile actual head/journal; нет ложного cancelled и destructive rollback | T08 |
| 2000 tasks, slow SSE, orphaned backend read | Bounded calls/bytes, честный stale UI, после reconnect свежий snapshot | T03/T11 |
| Redacted export → import/repair после disk-full | Проверяются export hashes/provenance; history не подменяется, restore coherent | T17 |
| Non-code result | Свой finish/integrator без обязательного Git worktree/фиктивного commit | T09 |

Каждая строка требует отрицательный контроль: намеренно сломанный binding/classifier/guard должен ронять проверку. Для end-to-end обязательны поставляемая composition и реальные локальные adapters; fake модель подменяет только ответы провайдера. Ручная оркестрация тестом внутренних stage методов этого не доказывает.

**Стандартная локальная проверка после code task:** targeted `node scripts/run-tests.mjs ...`, package/workspace typecheck/build по радиусу изменения; по окончании группы — `corepack pnpm run check`. `node scripts/verify-dsh-compatibility.mjs --dsh-checkout C:/Reposit/deepseek-harness/dsh-0.2.1-rc.5` подтверждает target contract, а не весь live runtime. Профильные и model/GUI gates отдельны. Нельзя выбирать числа тестов литералом как критерий покрытия.

## 11. DAG, реалистичный объём и условия остановки

Стрелки — транзитивное сокращение dependencies §9: повторные связи с обязательными предками опущены. При изменениях сверять reachability всех T01–T22, а не только отсутствие цикла в картинке.

```mermaid
flowchart TD
  T01 --> T02
  T01 --> T03
  T01 --> T04
  T04 --> T06
  T04 --> T07
  T06 --> T05
  T07 --> T05
  T02 --> T08
  T03 --> T08
  T05 --> T08
  T08 --> T09
  T08 --> T10
  T02 --> T11
  T03 --> T11
  T10 --> T12
  T11 --> T12
  T12 --> T13
  T10 --> T14
  T10 --> T15
  T09 --> T16
  T14 --> T17
  T09 --> T18
  T17 --> T18
  T12 --> T19
  T17 --> T19
  T13 --> T20
  T15 --> T20
  T16 --> T20
  T18 --> T20
  T19 --> T20
  T18 --> T21
  T21 --> T22
```

Независимо можно исследовать/изменять T02, T03 и T04 с чёткими владельцами; общие catalogs/app wiring идут последовательно. UI/legacy/процедуры распараллеливаются только после заморозки application contracts. Для выполнения нескольких задач агентами каждый получает закрытый scope и список shared interfaces; один integrator владеет migrations/catalogs/exports.

Оценка **P с низкой уверенностью**, не измеренная скорость агента: стабилизация/rc.5/composition/operator recovery — **20–40 инженерных дней** с учётом T05-A…D; оставшиеся UI/legacy/work types/procedure/operations — **25–45 дней**; независимая release acceptance/repair — **10–15 дней**. Итого полнота Stage5/Q — **55–100 инженерных дней**, часть параллелится; ожидание внешних разрешений/credentials/CI не включено. Harness² screening ещё **5–10 дней** плюс переменная стоимость модели, certification определяется pilot. Это planning range; после T05-A/B и первого T11 benchmark переоценить по throughput и discovered defects.

| Milestone | Обязательная граница | Чего он ещё не доказывает |
|---|---|---|
| **M0 — safety foundation** | T01…T04; board regressions, safe runtime, backup/restore | Автономный worker/reviewer pipeline |
| **M1 — operator-ready code RC** | T05…T08, code-часть T09, T10…T12, T14/T17/T19 в явном code scope; context/request guards/recovery обязательны | Остальные work types, Idea Bank/Role Lab/procedures/learning, actual cutover. Частичный T09 не отмечается полностью выполненным |
| **M2 — feature-complete Stage5 RC** | Все T02…T19 и T20-RC; шесть work types, полный B/Q mapping | Отдельно ограниченные actual cutover/canary, если они ещё pending |
| **M3 — production accepted** | Разрешённый coherent cutover, post-cutover doctor/GUI/task/recovery observation и T20-final | Будущую пользу Harness²; T21/T22 остаются optional research |

M1 позволяет выпустить полезную code-поставку с deferred B/Q и отключёнными capabilities. Нельзя закрыть B-42 или весь Q-47 только rehearsal. Переход к M3 не выводится из elapsed time или права писать этот план.

**Стоп/пересмотр зависимого выполнения:** два последовательных infrastructure failures одного внешнего шага без новой причины; changed source/lock/runtime pins; исчезновение необходимой backend capability; непроверяемый обязательный cost ceiling; новое P0 loss/security нарушение. Остановить соответствующие model calls/mutations, сохранить unknown state и диагностировать; независимые read-only checks/планирование продолжаются. Отрицательная/inconclusive benefit/cost Harness² останавливает promotion этой feature, а не весь Stage5. Не расширять права и не обнулять бюджет для повтора.

## 12. Что из отчётов субагентов принято, исправлено и отклонено

Это существенная часть независимого анализа, а не формальность.

- **Принято:** C выявил SQLite WAL-reset; основной агент проверил upstream release notes и реальные версии обоих Node. A дал single-pointer accessibility и slow-client критерии; B/G — durable recovery и отделение workflow от agent; D — outcome eval/provenance; E — ограничения upstream method/installation; F/H — конкретные host integrations и version boundaries.
- **Исправлено:** F сделал слишком сильный вывод о неработающем OpenCode integration по README; `src/index.ts → Controller.start → runBridge` существует. F повторил исторический Helios P0 без учёта нижнего Round-6 раздела; gate code и новые acceptance claims учтены. F не нашёл содержательный fork; 3ae3ae подтверждён отдельно. Дата создания публичного upstream/статьи не доказывает отсутствие всех более ранних неизвестных интеграций.
- **Дополнительно проверено:** Asiu-x не смешивается с `wanghailongwang/dsh-harness2` из marketplace: старый tested DSH у Asiu-x — `0.1.5-rc.1`, а не заявленный другим пакетом alpha target. G не идентифицировал Harness² своим поиском; его отрицательный вывод отвергнут по прямому upstream/статье и отчётам E/F. Числа тестов/вызовов из внешних отчётов принимаются только как заявленные, если не извлечены из raw evidence.
- **Отклонено как избыточное для текущего кода:** предложения построить новый Node sidecar control plane, новые lease/task/outbox/audit schemas и второй cost meter. MyWork уже имеет эти механизмы; цена новой authority не оправдана.
- **Отклонено как недоказуемая гарантия:** generic exactly-once для всех внешних эффектов и takeover «раньше TTL» без объяснения модели; используются fencing/idempotency/reconciliation и честные сроки lease expiry + acquisition/reconcile.
- **Отклонено как неверно калиброванная приёмка:** обещание на 30 задачах доказать +3 п.п. с нижней 95% границей >0 и лимит полной PPC-стоимости 1.5× при примерно 4k rollouts. Pilot нужен для оценки дисперсии/стоимости и выбора полноценной certification.
- **Уточнено:** текущие MCP/OpenCode/OTel docs не выдаются за исторически неизменные сентябрьские API; exact revision capability проверяется отдельно. Встраивание OpenViking необязательно только потому, что он обнаружен в экосистеме.

## 13. Итоговая граница результата исследования

Получен план с владельцами файлов, интерфейсами, dependency order, регрессиями, gates и архитектурными решениями без дополнительных вопросов пользователю. Вторая редакция дополнительно прослеживает context → raw model payload, model request → reservation/usage, review admission → независимый verdict → integration и human wait/stop → подтверждённый lifecycle. Два runtime probe дополняют прежние board воспроизведения. Улучшения adoption/ClaimSaga/CAS resolver сохранены; библиотечные успехи не выдаются за готовую автономную поставку.

Ни положительные результаты статьи Harness², ни внешние self-reported tests, ни старый зелёный gate не являются доказательством пользы и готовности именно этой production-композиции. Историческая начальная последовательность T01/T02/T03/T04 → T06/T07 → T05 уточнена оперативным срезом §1.1: после доставленных T05-C/T05-D1/T05-D2a реализованы T05-D2b и T08 (B-37) — см. §1.1 и evidence `stage5-t05d2b-2026-11-05.md`, `stage5-t08-implementation-2026-11-06.md`, `stage5-t08-gate-2026-11-06.md`; срез исправлений глубокого ревью принят и закоммичен в `974009b`. Кампания 2026-11-07 ([план 26](26-STAGE5-TAILS-2026-11-06.md), [evidence](evidence/stage5-tails-2026-11-06/REPORT.md)) закрыла хвосты T05-C (monetary/doctor/retry envelope/workspace-day projection), code-милстоун T09 и T10 (facts/session links/детали/evidence route); полный T09 (пять non-git paths и acceptance) и остаток T05-C остаются открытыми, Stage5 целиком не закрыт. Следующий срез — полный T09 по §11 и операторские поверхности/оставшиеся T10 consumers, не повторяя принятые срезы. T21/T22 остаются управляемым исследованием и не задерживают завершение основного продукта.
