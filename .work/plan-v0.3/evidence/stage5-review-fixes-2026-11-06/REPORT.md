# Stage 5 — исправления ревью и S5-08, 2026-11-06

Основание: [глубокое ревью](../stage5-deep-review-2026-11-05/REVIEW.md), [план исправлений](../../25-STAGE5-REVIEW-FIXES-2026-11-06.md). База исполнения — `26df393`, ветка `stage5/board-surface`; изменения оставлены в working tree для просмотра. Исторические probes доказывают старые дефекты и не являются ожидающими успеха тестами текущего кода.

**Результат:** исправления реализованы и одобрены независимым reviewer. Полный запуск дал **2375/2376**; единственный отказ вызван слишком длинным выбранным TEMP (`$GIT_DIR too big`). Соответствующий набор в коротком стандартном TEMP — **6/6 PASS** на том же коде. Таким образом, все сценарии проверены, но canonical `check` в сохранённом общем запуске имеет **exit 1**, а не формальный PASS. Live/release-приёмка Stage5 этим не закрывается.

## Объём и решение

| Находка | Реализация / повторная верификация |
| --- | --- |
| №1: integration без lease | Обязательный `controllerEpoch()` у integrator/composition/continuation; production использует `holdsLease()`, независимо от admission. Captured epoch локальна вызову, переносится в metadata, проверяется перед effects и внутри каждой SQL-записи. Потеря lease не запускает abort/escalation/noteRefusal старого owner. Recovery отдельно проверяет fresh approval, provenance, graph и re-entry после await. Терминальный replay остаётся чтением. |
| №2: свежая integration schema | Исправление SQL уже в базе: свежий INSERT и upgrade существующего ledger проверяются актуальными integration-ledger/operator suites. Второй schema fix не добавлялся. |
| №3: unknown reviewer навсегда failed | В `finish` передаётся полный `Result<AttemptRunAnswer>`; recorded verdict первый. Bound running unknown/refusal/exception/yield остаётся для adoption той же session. Реальный attempt-run wrapper сохраняет checkpoint/session/floor до scope/prompt, post-hook start throw возвращает unknown. Guard не допускает stop/status/resume во время локального admission и снимается до наблюдения модели. Известный terminal без verdict сохраняет failure/escalation. Исторические terminal failed rows не оживляются. |
| №4: sweep после 16 failures | Уже доставлены durable acknowledgement и attempted-at rotation; проверяются >16 failures, перезапуск и временный отказ carrier. |
| №5: stop/yield consumers | Уже доставленные run/resume/decision-delivery/stop-and-cancel пути повторно проверяются; stop требует подтверждения остановки, yield сохраняет checkpoint и связанное решение. |
| №6: reservation считает LLM | Уже доставленная фазовая reservation policy проверяется scheduler regressions; unphased attempt не занимает LLM-слот. |
| S5-08: медленный SSE | На первом `write === false` cleanup и `destroy()`, дальнейших writes нет. На каждом `onopen` клиент обновляет snapshot через прежний single-flight/dirty catch-up. |

Новых зависимостей, очередей, миграций и публичных enum нет. Required callback обновлён во всех production callers и тестовых фабриках. Обновлён executable anchor реестра scheduler events.

## Проверки

- Baseline до изменений: 102/102 (`baseline-tests.log`).
- RED reviewer: `reviewer-red.log`; GREEN до SSE/lease: 49/49 (`reviewer-green.log`).
- RED SSE server/client: `sse-red.log`, `sse-client-red.log`. Первый combined run 107/108 (`reviewer-sse-green.log`): новое ожидание теста ошибочно запрещало последовательный catch-up при invalidate во время fetch; тест исправлен, действующий dirty loop сохранён.
- RED lease: `lease-red.log`; пять воспроизведений ошибочно продолжали работу старого owner. Новые регрессии проверяют pending approval/takeover, loss после diff/land/commit, два concurrent вызова разных эпох, границы composition и recovery, изменение caller metadata, replay без lease и healthy hold.
- Первый целевой прогон: 229/231 (`targeted-first.log`), два upkeep-отказа — callback в тестовой composition и сместившийся production anchor; исправлены.
- Shared attempt-run RED: `reviewer-real-port-red.log` (terminal failed вместо held), `start-admission-red.log` (ложное stop-подтверждение во время admission). Delta GREEN: 220/220 (`delta-green.log`), final admission/policy/turn/ledger 83/83 (`admission-policy-green.log`).
- [Независимое итоговое ревью](final-review.md): одобрено после исправлений; 5/5 focused checks, открытых Critical/Important/Minor нет.
- Промежуточный full check прерван после typecheck/build/smoke из-за найденной reviewer ошибки общего start-порта (`pre-review-check-interrupted.log`); это не итоговый gate.
- Sandbox-прогон дошёл до tests, но loopback `connect 127.0.0.1` получил `EACCES` (`http-chunked-isolation.log`, `sandbox-check-interrupted.log`, `sandbox-tests-interrupted.log`). Те же HTTP tests вне sandbox — 12/12 (`http-loopback-verified.log`). Canonical full check перезапущен вне sandbox; продукт не менялся ради окружения.
- Полный `check`: runtime, workspace typecheck, build и smoke — PASS; tests **2375 PASS / 1 ENV failure / 0 skipped**, 2376 всего (`full-check.log`). Git for Windows отказал до проверки evidence key: выбранный длинный scratch-путь превысил предел `$GIT_DIR` (`long-attempt-isolation.log`). В стандартном `C:/Users/Dmitry/AppData/Local/Temp` тот же `production-review-evidence` suite — **6/6 PASS** (`short-temp-verified.log`), включая оба длинных attemptId. Исправлений кода/ослабления assertions/skip не делалось.
- Повтор всего 13-минутного test suite не добавлялся после этого environment-only повтора: исходники не менялись, все остальные 2375 тестов общего запуска прошли, весь затронутый набор повторён. Сохранён честный exit 1 исходного `check`; проверки plan/ledgers, которые его wrapper не запустил после failure, выполнены отдельно.
- SHA-256 сверка после всех запусков: **544/544 файлов неизменны** (`gate-source-manifest.json`, `gate-source-verification.json`). Scope — tracked product, tests, scripts и root manifests; docs/evidence исключены и дописывались по результатам gate.
- Финальные plan citations, repository ledgers и `git diff --check`: результаты в `final-doc-checks.log`.

Тесты используют отдельный writable TEMP вне репозиториев, чтобы Git setup, atomic rename и Beads discovery не зависели от sandbox TEMP/родительского checkout. Профиль DSH не используется. Node 24.22.1, SQLite 3.53.4, pnpm 12.4.2.

## Первичные источники и граница гарантий

Семантика `write()` и `destroy()` сверена с [Node 24 HTTP](https://nodejs.org/docs/latest-v24.x/api/http.html#responsewritechunk-encoding-callback) и [OutgoingMessage.destroy](https://nodejs.org/docs/latest-v24.x/api/http.html#outgoingmessagedestroyerror). Повторное открытие EventSource сверено с [WHATWG processing model](https://html.spec.whatwg.org/multipage/server-sent-events.html#processing-model-15), проверено 2026-11-06. Немедленное отключение вместо ожидания drain — согласованная политика этого invalidate/snapshot feed, а не требование HTTP.

Уже начатый внешний Git/process effect нельзя отменить одной проверкой epoch; защита останавливает следующие эффекты и записи старого owner, а новый owner сверяет journal с Git. Регрессии используют реальные SQLite и Git там, где проверяют их семантику, и контролируемые порты для воспроизводимых await-окон. Paid canary, live profile/cutover, аппаратная нагрузка медленного браузера и весь оставшийся Stage5 в этот срез не входят. T05-C, T09 и дальнейшие release gates остаются открытыми.
