# Stage 5 — T05-D1: автономный ревьюер (2026-11-04)

Срез делает первую часть T05-D плана (`24-STAGE5-CONTINUATION`, §T05-D «автономное продолжение»): очередь ревью получает потребителя, который сам запускает независимое ревью модели и выносит вердикт через существующий `ReviewLaunch.rule`. Продолжение после approve (integrate/finalize) и human gate интеграции — следующий срез (T05-D2), он зависит от T07. Что не сделано, перечислено в «Не закрыто». Открытые вопросы решены так, чтобы при сомнении вердикт не выносился (fail-closed).

## Что было

- Планировщик уже допускал ревью: `kind:'review'` с `reviewId` и независимым `agentId`. Независимость и отсутствие write-разрешения проверял `authorizeOperation` в `core/scheduler.ts`.
- Приёмник допусков в `app.ts` отдавал такой допуск в `admission-routing`, и тот записывал `unrouted` / `CLAIM_UNROUTED_KIND`. Ревью оставалось в `queued` навсегда, если вердикт не приносил внешний вызов `reviewPath.rule`.
- `ReviewQueue.scopeOf` (`ReviewRunScope`: preset, `read-only`, пакет доказательств) не имел потребителя.
- Порт попытки (`AttemptRunPort`) не передаёт текст модели: по `§8` сырые события сессии остаются у владельца.

## Решения

1. **Вход — тот же приёмник допусков.** Допуск `kind:'review'` сначала получает `ReviewRunner.admit`, как worker-допуск получает `RejectContinuation.admit`. Без runner'а (seam не собран) поведение прежнее: `unrouted`. Новая очередь или движок не вводятся.
2. **Claim — через `ReviewQueue.claimReview`.** Actor — `{kind:'agent', grant:{agentId, permissions}}`. `agentId` берётся из допуска, `permissions` — из blueprint допуска в объявленной команде (`team_blueprint`). Нет blueprint или он не читается → отказ без claim. Очередь сама повторно проверяет независимость и отсутствие implementation-write.
3. **Книга прогонов ревью — durable.** Новая миграция `review-run` выдаётся аллокатором и стоит последней. Таблица STRICT, одна строка на ревью:
   - `review_run(review_id PK, run_id UNIQUE, task_id, attempt_id, workspace_id, reviewer_id, session_id, state, verdict, reason, started_at, updated_at)`;
   - состояния: `starting → running → verdict → ruled`, а также `failed`.
   Строка вставляется до claim. Повторный допуск того же ревью находит строку и ничего не запускает: ровно один прогон ревьюера на ревью.
4. **Вердикт — только структурированный, только своей сессии.** Хост получает инструмент `mywork_review_verdict` с параметрами:
   - `verdict`: `approve` | `reject` | `escalate`;
   - `summary`: 1–2000 символов;
   - `findings`: до 50 строк, каждая до 1000 символов;
   - `gate`: один из §28 gates, обязателен для `escalate`.
   Execute берёт id сессии из `exec.agent.session.header`. Сессия должна быть привязана к строке в `running`, иначе вызов отклоняется: чужая сессия, worker, subagent ревьюера, второй вызов. Вердикт пишется в строку в одной транзакции, побеждает первый. Текст ответа модели вне инструмента не читается и вердиктом не считается.
5. **Сессия ревьюера — отдельный порт прогона.** Это тот же `createAttemptRunPort` поверх DSH runtime, но со своей книгой сессий. `runId` = `review-run:<reviewId>`, и он не пересекается с id попыток.
   - Scope: preset — из объявленного blueprint ревьюера (`blueprint.preset`), так же как у worker'а в `attempt-launch`. Константа `REVIEW_AGENT_PRESET` очереди не объявлена ни в одном профиле, и сессия на ней не собралась бы. Нет preset'а → прогон не стартует. `permission: 'read-only'` (`REVIEW_HARNESS_POLICY`), рабочая папка — checkout проверяемой попытки (`attempt_worktree.path`).
   - `beforePrompt` привязывает сессию к строке и к книге запросов (решение 6) до первого запроса модели. Если привязать нельзя, prompt не уходит.
6. **Ревьюер не обходит §30.** Книга запросов T05-C получает миграцию `model-request-reviews`: `model_session.review_id`.
   - Сессия ревью регистрируется на задачу и workspace проверяемой попытки, поэтому токены идут в те же ledger'ы `task` и `workspace-day`.
   - Шаги считаются по прогону ревью: в `attempt_id` строки запроса пишется `review-run:<reviewId>`. Шаги worker'а не смешиваются с шагами ревьюера.
   - Шаг сессии ревью допускается только пока строка `review_run` в `starting`/`running`. Шаг после вердикта или сбоя отклоняется.
7. **Доказательства в prompt — из пакета, ограниченно.** Prompt собирается из `ReviewEvidencePackage`: diff, отчёт worker'а, gate-results. Каждый artifact читается из evidence store по ref'у и hash'у и ограничен 64 KiB; всё вместе — 256 KiB.
   - Нечитаемый artifact или переполнение → прогон не стартует, строка `failed`. Урезанный пакет модели не отдаётся.
   - Gates: ревью существует только если `requestReview` уже проверил gate-results (`assertGatesSatisfied`). Модель не объявляет gate PASS; её текст о тестах не влияет ни на что.
8. **Вердикт → `ReviewLaunch.rule`.** Его выносит доверенный runner, а не модель. Actor тот же, что у claim.
   - `worktree` = `{worktreeId: attemptId, cwd: attempt_worktree.path, baseSha: attempt_worktree.base_sha}`.
   - Для `reject` дополнительно `findings: {summary}`, `controllerEpoch` из runtime и `leaseMs` из политики.
   - `escalate` не выносится. `rule` требует причину из закрытого каталога `needs-attention`, а ни одна не означает «ревьюер просит человека». Выдумывать причину нельзя, поэтому вердикт сохраняется в строке, строка получает `failed` с кодом `ESCALATION_HELD`, и ревью остаётся в `reviewing` до T07.
   `STALE_APPROVAL` и прочие отказы очереди записываются как `failed` с кодом; повторный rule того же вердикта — no-op очереди.
9. **Неуспех не становится вердиктом.** Сессия завершилась не `completed`, end неизвестен, вердикт не записан или не прошёл проверку → строка `failed` с причиной, ревью остаётся в `reviewing`. Не approve, не reject, не новая попытка. Это видно в `reviewRunner.entries/stats`.
10. **Рестарт.** При старте (`reconcile`) строки в `starting`/`running`/`verdict` разбираются так:
    - `starting` без сессии → `failed` («crash before session»). Сессии могло не быть, а запуск второй без знания о первой — двойная работа;
    - `running` с сессией → adopt через `resume` того же порта. Checkpoint тот же, что у попыток, по `runId`;
    - `verdict` → `rule` повторяется. Он идемпотентен по состоянию ревью.
    Второй claim и второй prompt не делаются.
11. **Без транзакции через I/O.** Claim, запуск сессии, чтение artifact'ов и rule идут вне транзакций книги. Транзакции только пишут строку.

## Что изменено

- `controller/review-run.ts`, новый модуль:
  - миграция `review-run` и книга `createReviewRunBook` с методами `begin`, `bind`, `record`, `read`, `settle`, `pending`;
  - `parseReviewVerdict`, инструмент `createReviewVerdictTool` / `mountReviewVerdictTool`, `renderReviewPrompt`;
  - `createReviewRunner` с методами `admit` и `reconcile` и записями/счётчиками для surface.
- `controller/model-request.ts`: `registerReview(sessionId, runId)`. Шаги сессии ревью считаются по `review-run:<id>`, токены — по задаче и workspace. Шаг допускается только при `review_run.state ∈ {starting, running}`. После рестарта сессии живых прогонов читаются из книги.
- `controller/app.ts`:
  - миграция в аллокаторе (последней);
  - опция `reviewRun`;
  - приёмник допусков отдаёт `kind:'review'` runner'у, если тот собран и admission открыт;
  - runner собирается рядом с `rejectContinuation`; права и preset читаются из `teamState.agents()` на каждый вызов; artifact'ы — из evidence store; задача — из графа;
  - `reconcile` запускается после взведения планировщика как отслеживаемая работа;
  - surface `reviewRunner`.
- `controller/index.ts`: книга, порт ревьюера поверх того же runtime и checkpoint store, `requests` = книга запросов T05-C, монтирование инструмента. Всё это только при включённом `attemptRuntime`. Экспорт API.

## Тесты

- `tests/review-run.test.mjs`, 11 тестов:
  - порядок миграции;
  - закрытая форма вердикта;
  - книга (один прогон, одна сессия, первый вердикт);
  - инструмент (только своя сессия, `concludeTurn`);
  - approve (grant, read-only scope, checkout, prompt, регистрация в книге запросов, `rule`);
  - reject (findings, epoch, lease);
  - отказы (нет вердикта, escalate, `STALE_APPROVAL`);
  - необъявленный ревьюер или нет preset'а → ни claim, ни строки;
  - пакет (нечитаемый, больше лимита, не UTF-8) и не read-only scope → сессия не стартует;
  - рестарт (unbound → `failed`, bound → adopt, `verdict` → `rule` без сессии);
  - книга запросов для сессии ревью.
- Пины миграций: smoke (+17), `app-store` (17), `instance-migration` (13 удержанных), `model-request` (последние три).
- Прогоны:
  - `review-run`, `model-request`, `app-store`, `instance-migration` — 41/41;
  - `scheduler-events`, `review-production`, `review-reject-continuation`, `admission-routing`, `stage4-gate`, `integration-production`, `production-review-evidence`, `review-scheduler-source` — 95/95;
  - smoke пройден.
- Негативные контроли (`nc_t05d.py`) — 11/11 красные. Мутации:
  - книга не отсекает дубль;
  - поздний вердикт заменяет первый;
  - gate разрешён вне escalate;
  - escalate выносится;
  - запускается не read-only scope;
  - нет лимита на artifact;
  - строка `verdict` идёт через resume;
  - ход не завершается после вердикта;
  - grant теряет права;
  - сессия ревью переживает свой прогон в книге запросов;
  - сессия ревью не регистрируется в книге запросов.

## Не закрыто (T05-D2 и далее)

- approve → integrate/finalize не запускаются автоматически. Задача остаётся в `approved`, а интеграцию вызывает `integration.integrate`, как раньше.
- Human gate интеграции и ответ на него — T07/T08.
- `failed` прогон ревьюера не переводит задачу в `needs-attention`. Для этого нужна новая причина каталога (CHECK-миграция) или решение T07. Сейчас ревью остаётся в `reviewing`, а запись видна в surface.
- Сквозной тест через `createMyWorkApplication` (объявленный ревьюер, второй тик, review-допуск → runner → `rule`) не написан. Проводка `app.ts` проверена типами, а существующие сьюты без `reviewRun` не изменились. Сквозной путь войдёт в T05-D2 вместе с приёмкой «worker → reviewer reject → новая попытка → approve → integrate».
- Инструмент `mywork_review_verdict` зарегистрирован глобально и виден всем сессиям хоста. Чужие вызовы отклоняются, но инструмент занимает место в схеме инструментов. Сузить можно через `tools.restrict` в scope preset'а ревьюера, когда он появится.
