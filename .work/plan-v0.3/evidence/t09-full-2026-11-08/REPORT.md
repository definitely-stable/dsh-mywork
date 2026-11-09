# T09 full — non-Git integration strategies, publish/receipt runtime, work acceptance: campaign

**Итог:** полный T09 в объявленном объёме среза 28 реализован в рабочем дереве на базе `67f1c23`: пять non-Git integration paths, immutable/versioned publication ledger, publish/manual-receipt runtime, `work-acceptance` HumanDecision с CHECK-миграцией, durable work-type plan на попытке и `resumeWaiting`-проверка, шесть headless E2E с реальными artifacts и human receipt. Независимые read-only ревью каждого среза, исправления владельцами и delta-верификация. Финальный полный gate — см. §Gate.

[План 28](../../28-FULL-T09-2026-11-08.md) · [Plan 24 §T09](../../24-STAGE5-CONTINUATION-2026-11-02.md) · [Plan 26 §B](../../26-STAGE5-TAILS-2026-11-06.md)

## 1. Базовая линия

- Base SHA: `67f1c23` (`feat(stage5): close the handed-over T05-C accounting remainder`), ветка `stage5/board-surface`, tracked tree чистый; slice-A закоммичен `b04d165`, остальные срезы — рабочие коммиты кампании (см. историю).
- Окружение: Node v24.22.1 (pinned), pnpm 12.4.2 через `npm_execpath`, TEMP/TMP вне репозитория; build/test под `.tmp/gate-lock.mjs` + `with-build-lock`.
- Общий принцип: один integrator/state machine/ledger, dispatch по `FinishCriteria.integrationStrategy` (ADR028: меняется поведение интегратора, не state machine).

## 2. Что сделано (срезы A–E)

### A — контракты и pure core
`WorkTypePlan`/`WORK_TYPE_PLANS` (execution+integration+acceptance+evidence) и total `resolveWorkTypePlan`; closed publish vocabulary (`design-doc`, `manual-receipt`, `command-receipt`, `web-citation`, typed payload = artifact bytes, canonical encoder, 256 KiB bound, DELIVERABLE/PUBLICATION membership); `HumanGate += 'work-acceptance'` (append); `WorkAcceptancePort`/`ArtifactPublishPort`; `AttemptRecord.workType?`/`ClaimCommand.workType?`; core: все шесть типов runnable, typed unreadable/plan-mismatch refusals, `acceptanceFromDecision`, `deliverableKindFor`. ADR028:403 no-worktree ожидание для `non-git-ops` — явно записанное отклонение (repo use разрешён, worker-report пишется только прогоном), не тихое переопределение.

### B — durable plan и execution-поверхность
Аддитивная миграция `attempt-work-type` (`attempt.work_type` CHECK по шести frozen литералам); план пишется тем же §9 INSERT, читается с попытки; precheck решает план из task до claim/prepare; worker сверяет durable-vs-admission plan до session (typed mismatch, без settle); workspace-gates только для `git-merge`; R-81 successor наследует план; `resumeWaiting` primary-проверка в `createWaitContinuation.resume` до `resumeFromHuman` (attempt остаётся `waiting-human`, wait `open`, delivery `unknown`) + defense в `resumeWaiting`; `admission-routing` передаёт workType в ClaimCommand.

### C — work-acceptance gate и publish runtime
Новая миграция `work-acceptance-gate`: frozen old `HUMAN_GATE_CHECK` не тронут, CHECK расширен через `rebuildTable`+`replaceOnce` (legacy rows переживают upgrade); `createWorkAcceptance` (детерминированный op-id, accept-only, 24h, lease fence, одна question per task, live-attempt refusal, no delivery); `artifact_publish` ledger (op-id UNIQUE, (task,kind,version), (task,kind,content_hash), task_revision, actor); `publishEvidence` application command (carrier rule, identity agreement, CAS/lease/replay, artifact+ledger+audit in one tx, no outbox); `publishDeliverable` (source scope/settled attempt validation, version MAX+1, replay-before-CAS, double-publish returns operator row).

### D — integrator dispatch и composition
`IntegratorDeps`/`IntegrationCompositionDeps` += required `acceptance`/`publication` (asserted at wiring); `admit` dispatch по плану: git-merge — прежние 13 guards/approval/landing/gates/finalize без изменения поведения, non-Git — без Git subject/guards/landing/gates, review-approved invariant сохранён; publication (publish/receipt) или none; acceptance всегда/после publish/до done; pending — non-terminal ok, row open, task `integrating`; answered — finalize `done`; expired/cancelled — `FINISH_CRITERIA_UNMET`; ledger `integration-work-types` migration (strategy CHECK на 5 значений: git landing values + 3 non-Git; Git SHAs nullable; frozen old literals untouched, fresh+upgrade проверены); continuation resume без Git; integration-resume для non-Git — typed `CAPABILITY_UNSUPPORTED` (stated boundary); task-stop не выдаёт rollback; app.ts wiring четырёх allocator-tail миграций (v32–v35), портов и publish-команды; pins 29/35, scheduler anchor.

### E — шесть headless E2E и pins
`tests/work-types-e2e.test.mjs` (12 тестов): матрица по всем шести типам через реальную композицию (`createMyWorkApplication` + real SQLite + fake session/Git/gates/model) — worker→review approved→integrate (publish/receipt/none; code=git-merge)→`work-acceptance`→операторский answer→finalize `done`; durable assertions: attempt.work_type, real artifact kinds, artifact_publish version/hash, answered human_decision, integration state/strategy, ноль Git-эффектов для non-Git; отказы: missing artifact, pending/expired acceptance, forged/foreign actor, wrong integration mode, replay без double-publish. Lead-approved plan-scoped review admission (`review-queue.ts`): strict §19 gates только для git-merge, non-Git admitted с `gates: []`, negative control для code. Pin-обновления (smoke/app-store/model-request/instance-migration/human-decision) проверены.

## 3. Ревью, фиксы и верификация

| Срез | Независимое ревью | Фиксы | Верификация/дельта |
|---|---|---|---|
| A | PASS WITH FINDINGS (`A-review.md`) | F1 MAJOR carrier + F2–F5, F7, F8 (`A-core-implementation.md` §7) | FIXES PARTIALLY VERIFIED (все заявленные фиксы подтверждены; F6 — owner item) + N1–N6 delta-раунд (`A-fixes-verification.md`) |
| B | PASS WITH FINDINGS (`B-review.md`) | F1 record (E ownership) + F2 test, F3 frozen CHECK, F4, F5, F6 + gate-fix для full-row snapshot (`B-exec-implementation.md` delta/gate sections) | FIXES VERIFIED (`deltas-verification.md`) |
| C | PASS WITH FINDINGS (`C-review.md`) | F1 cross-seam test+doc, F2 live-attempt refusal, F3 actor fields, F4 attempt scope, F5 identity order, F6 replay order, F7 legacy filter (`C-control-implementation.md` §8) | FIXES VERIFIED (`deltas-verification.md`) |
| D | PASS WITH FINDINGS (`D-review.md`): 2 MAJOR (cancelled acceptance как pending; task-stop already-completed над landed non-Git) + 2 MINOR (returned publication discarded; source-only branches) | F1 cancel→`FINISH_CRITERIA_UNMET`, F2 stop classification по graph `done` + pending-stop/escalation, F3 returned publication verified, F4 три branch-теста + E-F1 seam proof (`D-integration-implementation.md` §9) | fix-верификация: `D-E-fixes-verification.md` |
| E | PASS WITH FINDINGS (`E-review.md`): 1 MAJOR (матрица не наблюдает integrator publishDeliverable для document/manual) + F2–F7 | F1 exactly-one publication row + hash/id равенство + D seam proof как именованное доказательство; F2 git-call snapshot; F3 honest seed; F4–F7; F8–F12 nits (`E-e2e-implementation.md` §8) | fix-верификация: `D-E-fixes-verification.md` |

## 4. Findings final review rounds и disposition

- **D-review F1 MAJOR** (integrator ждал «не answered/expired», поэтому `cancelled` acceptance навсегда оставался «pending»: ok/landed/integrating без done и без отказа) — исправлено: ждать только `state==='pending'`; `none`/cancelled падают в `evaluateFinishCriteria` ⇒ typed `FINISH_CRITERIA_UNMET`; тест `tests/integration-nongit.test.mjs:280`.
- **D-review F2 MAJOR** (task-stop над landed non-Git отвечал already-completed, хотя задача оставалась `integrating`, intent закрывался как cancelled) — исправлено: классификация читает graph после finalize, `already-completed` только для `done`, иначе pending-stop `integration-finalize-incomplete:<state>` → существующая escalation; тест `tests/operator-stop.test.mjs:841`, прежние already-completed пины зелёные.
- **D-review F3 MINOR** (returned publication игнорировался) — integrator читает и верифицирует возвращённую публикацию (kind=deliverableKindFor, taskId, publishId/operationId/artifactId/SHA-256/version/owner actor); mismatch ⇒ `CONTRACT_MISMATCH / publication-unverified` на открытой строке; тест `tests/integration-nongit.test.mjs:434`. `publicationOf(integrationOp)` по-прежнему не требуется (C-review F1).
- **D-review F4 MINOR** (source-only branches) — добавлены тесты: non-Git recovery refusal (`integration-resume.test.mjs:548`), non-Git stop barrier+manifest (`operator-stop.test.mjs:634`), continuation acceptance waiting record (`integration-continuation.test.mjs:320`).
- **E-review F1 MAJOR** (матрица не наблюдает внутренний вызов `publishDeliverable` для document/manual: регрессия, скипающая публикацию, но оставляющая ledger landed + accepted, прошла бы) — матрица теперь утверждает ровно одну `artifact_publish`-строку на task и равенство `artifact_id`+`content_hash` исходному deliverable artifact; невозможность наблюдать внутренний вызов без monkeypatching заявлена явно, seam-proof — D's recording-publication loop `tests/integration-nongit.test.mjs:145-192` (по стратегии ровно один вызов, для none — ноль; `:193-220`).
- **E-review F2** — wrong-mode тест снимает и проверяет fake-git call log; **F3** — синтетический post-crash seed описан по полям и почему отказ остаётся load-bearing; **F4** — убрано устаревшее «scheduler-events red»; **F5** — replay assert `gates: []`; **F6** — stale-approval заявлен границей (у non-Git нет integration approval; Git-path suites покрывают); **F7** — `human-decision.test.mjs` добавлен в pin-список (18/18); **F8–F12 NIT** — exactly-one ledger row, content_hash document/manual, answered actor, post-approve gate-result emptiness, review_claim evidence refs.
- **Delta-верификация A/B/C** (`deltas-verification.md`): 19/19 finding IDs VERIFIED, 0 новых BLOCKER/MAJOR/MINOR; остаточные NIT (unreachable '' guards, docblock `publicationOf`, 256 KiB равенство только прозой) — записаны как границы, поведение не затронуто.
- **D/E fix-верификация** ([D-E-fixes-verification.md](D-E-fixes-verification.md)): независимый verifier подтвердил **FIXES VERIFIED** для D и E (combined FIXES VERIFIED). D-F1–F4 и E-F1–F12 — все VERIFIED (289 тестов зелёные: matrix 12/12, review-queue 8/8, integration-nongit+work-finish+ledger 49/49, operator-stop+resume+continuation 57/57, composition+production+stage4-gate 43/43, pins 80/80), плюс пробы: cancelled-acceptance теперь `ok:false/FINISH_CRITERIA_UNMET` (было `ok:true/landed`), cross-seam (одна операторская строка, `publicationOf(integrationOp) undefined`), restart (одна версия → done), missing-deliverable (typed `CONTRACT_MISMATCH`). Новых дефектов MINOR+ нет; два NIT — в одном месте §8 не хватает assert длины перед destructuring, и подпись «cancelled projection» при тесте с `state:'none'` (сама проекция покрыта `tests/work-type-plan.test.mjs:855`). Caveat: verifier-прогоны шли на системном Node v26.13.0 (не pinned v24.22.1) и без build/мутаций — pinned-сборку и полный suite подтверждает финальный gate на v24 (см. §6). Проверенные файлы побайтно совпали с закоммиченными HEAD-blob'ами.

## 5. Ограничения и границы (stated, не выдаются за закрытые)

- **No-worktree/no-session execution** для non-Git типов: ADR028:403 ожидает, что `non-git-ops` не создаёт worktree; этот deployment исполняет все шесть типов через изолированный session-runtime (run/review контракты path/diff-bound, worker-report пишется только прогоном). Интеграционная половина T09 (publish/receipt/none) реализована честно; no-worktree runtime — именованный remainder.
- **Review без diff** (для типов без diff) не реализован: review остаётся инвариантом и использует существующий checkout/diff пакет; non-Git review admitted без §19 gate-результатов (plan-scoped правило).
- **Verification names** (11 ADR028 имён) не машинно-проверяются: критерии остаются evidence+acceptance (как принятый code milestone); имена попадают в typed receipt payload/acceptance record.
- **Expiry re-request acceptance** не реализован (expired ⇒ typed refusal; повторный запрос — remainder).
- **HTTP/CLI publish route, GUI published evidence, doctor/aggregation** — T17/T10, не этот срез.
- No live-DSH canary/cutover; T05 целиком/Stage5 и поставочная acceptance не заявляются.

## 6. Gate (финальный полный check)

Команда (pinned Node v24.22.1, TEMP/TMP вне репозитория, outer gate lock; полный лог [gate/check.log](gate/check.log)):

`node scripts/with-build-lock.mjs workspace node scripts/workspace.mjs check`

- exit **0**: runtime PASS, typecheck 15/15, build 15 пакетов, smoke PASS, plan citations PASS (scope=full), ledger-sync PASS (repository-only).
- tests: **2630/2630**, failed/cancelled/skipped **0**, tests phase **840 133 ms**; полный gate ≈ 20 мин.
- source fingerprint: **553/553** файлов до/после gate, `changed: []` ([before](gate/source-fingerprint-before.txt) / [after](gate/source-fingerprint-after.txt)).
- Честная запись: первый полный прогон после фиксов ревью — exit 1, **2629/2630**: единственный флейк существующего lock-timing теста `tests/workspace-check.test.mjs` под параллельной нагрузкой (3/3 standalone прогона зелёные; повторный полный gate — 2630/2630 exit 0). Лог первого прогона — [gate/check-first-run-flake.log](gate/check-first-run-flake.log); environment/нагрузка, не дефект среза.
- Lead spot-check ключевых фиксов D/E (после фикс-раундов): integrator ждёт только `pending` acceptance и верифицирует returned publication (`packages/execution/src/integrator.ts:1305-1345`), task-stop классифицирует по graph `done` / `pending-stop integration-finalize-incomplete` (`packages/controller/src/task-stop.ts:899-916`), E-матрица проверяет exactly-one publication row и `content_hash` (`tests/work-types-e2e.test.mjs:254,1339`), D seam spy — `publishDeliverable` exactly once / zero ([tests/integration-nongit.test.mjs:151-210](../../../../tests/integration-nongit.test.mjs)). Независимая D/E fix-верификация, пришедшая после гейта, дала тот же вердикт (см. §4).

## 7. Коммиты

- `b04d165` — slice A: contracts/core (work-type plans, publish vocabulary, acceptance port).
- `1d11781` — slice B: durable attempt work-type plan, launch/worker/resumeWaiting revalidation.
- `14515ce` — slice C: work-acceptance gate + producer, artifact_publish ledger, publish runtime.
- `666ed6a` — slice D: non-Git integration strategy dispatch, composition и четыре allocator-tail миграции.
- `b002b94` — slice E: six-type headless E2E matrix + plan-scoped review admission.
- docs-коммит — план 28, обновления планов 24/26 и README, этот отчёт, ревью/верификации, gate-artifacts.

Изменённые исходники: `packages/contracts/src/{publish,worktype,security,claim,audit,index}.ts`, `packages/core/src/{worktype-plan,finish-criteria,index}.ts`, `packages/execution/src/{attempt-work-type,integrator,integration-schema,review-queue,store,service,worker,index}.ts`, `packages/controller/src/{work-acceptance*,artifact-publish-schema,publish,integration*,app,index,task-stop,scheduler-events,attempt-launch,human-wait,admission-routing,human-decision-store}.ts`, `scripts/smoke.mjs` и тесты/pins. Ничего не запушено; live DSH-профиль и доска не затронуты.
