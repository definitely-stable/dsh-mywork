# Board and Worker Refactoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Устранить дублирование проверок доски и завершения worker, сохранить публичную совместимость и защитные инварианты.
**Architecture:** Проверки дропа, resolver и legacy-перестановка сосредоточены в board-resolve.ts; board.ts отвечает за проекцию и порядок. Два входа worker используют одну внутреннюю завершающую последовательность.
**Tech Stack:** TypeScript, Node node:test, существующие pnpm/tsdown; новых зависимостей нет.
**Spec:** Запрос пользователя «проанализируй подробно каждый пункт и реализуй»; согласованные четыре пункта доски и следующий рефакторинг worker. ADR-030/035 и инварианты head/evidence R-73.

## Global Constraints
- Сохраняются package-root экспорты applyDropIntent, PlacementChange, resolveDropIntent.
- Legacy-вход остаётся reorder-only: проверяет order key, увеличивает одну columnRevision, сохраняет TaskState и boardRevision.
- Девять доменных зон, семь полос, владельцы состояний, CAS и operation identity не меняются.
- Схемы production, adapters, permissions, outbox, политика автоматического resume и ограничение CAS metadata в Beads не меняются.
- Исходные изменения доски включены в запрошенный анализ; .claude не входит в задачу.
- Работа выполняется inline в существующем stage5/board-review: задача включает его незакоммиченные правки. Merge, push и deployment не выполняются.

## Подробный анализ каждого пункта

### 1. Разобрать незакоммиченные изменения доски
В board.ts удалялись недостижимые ветки и поле fromZone результата: действующая функция допускает только перестановку в своей зоне. В runtime поле действительно не производится. Однако PlacementChange экспортируется из корня пакета: удаление optional-поля ломает код, обращающийся к PlacementChange['fromZone']. Поэтому поле сохранено для совместимости, что проверяется компиляционным fixture board-compat.type-test.ts.

Изменения board-resolve.ts добавляли изоляцию viewId, проверку типа причины, её Unicode-очистку и точную причину отказа admission. Исправленные в предыдущем срезе Unicode-regex сохранены вместе с регрессией. Дополнительный ResolveOptions.rezoneTargets не имел ни одного вызывающего и вводился для недостижимой сегодня неоднозначности зон. Неиспользуемая подмена таблицы убрана; штатный TARGET_STATE_REQUIRED остаётся зарезервированным в resolver и каталоге ошибок.

Комментарий о приоритете сохранённого порядка над срочностью оставлен: он объясняет существующую политику и её цену, а не вводит новое поведение. Начальный patch и копии файлов сохранены в .tmp/board-worker-refactor.

### 2. Устранить повтор проверок, сохранив совместимость
Поиск обнаружил вызовы applyDropIntent только в тестах. Это не доказывает отсутствия внешних потребителей: функция остаётся package-root экспортом, поэтому удалять её нельзя. Перемещены реализация и тип, а не публичный interface.

applyDropIntent и PlacementChange перенесены из board.ts в board-resolve.ts, корневой index.ts сохраняет прежние имена. Так не появляется цикл board.ts ↔ board-resolve.ts. package.json публикует только корень пакета; прямое расположение исходного модуля не является объявленным entry point.

Один приватный dropIntentError проверяет task/view identity, согласованность placement, исходную зону и ревизию, согласованность toState, тип причины и соседство с собой. Оба входа вызывают его в одном порядке. Ошибка view/placement не маскируется stale revision. Legacy-путь по-прежнему отвергает смену состояния и проверяет order key; resolver допускает только законный rezone.

Новая регрессия доказала первоначальный пробел: legacy-вход отвечал STALE_COLUMN_REVISION на запрос другого вида, вместо CONTRACT_MISMATCH. После исправления оба входа проверяют один и тот же договор. Детали ошибок task/revision сохранены или дополнены, известные коды отказов не ослаблены.

Дополнительная регрессия выявила ложный успех legacy-входа при draft → planned и assigned → executing: колонка совпадала, поэтому запрос принимался без смены состояния. Теперь явный toState, отличный от текущего, требует command path и отклоняется legacy-входом с TASK_CONFLICT. Допустимый draft → planned через production resolver сохраняется. Красный результат: legacy-state-red.log; исправление проверено обоими примерами.

### 3. Перенести проверки на production decision path
Тест, проверявший текст одной реализации регулярным выражением, заменён поведенческой таблицей через оба публичных входа. Проверяются чужие task/view, несогласованный placement до stale revision, перемещение исходной зоны, неверная ревизия, неизвестный/противоречивый toState, нетекстовая причина и соседство с собой.

Существующие тесты legacy-перестановки, order key и единственности размещения сохранены как проверки совместимости. Тест Unicode-причины также сохранён. Компиляционный fixture обращается к прежнему корневому типу, поэтому исчезновение fromZone теперь ломает typecheck. Controller board-command tests упражняют настоящий resolver, граф и SQLite после общей сборки.

Целевой набор доски: 75/75 pass. Исходный красный тест и ошибка TS2339 до исправления сохранены в board-red.log и результатах typecheck.

### 4. Проверить, отревьюить и зафиксировать срез
После каждого изменения запускаются typecheck и подходящие целевые тесты. Итоговая проверка включает workspace typecheck/build/smoke, весь набор тестов и citation/ledger gates на зафиксированных входах.

Git/Beads fixtures требуют запуска вне песочницы: ранее воспроизведён отказ записи .git/config во временном тестовом репозитории. Проверки не пропускаются и не ослабляются. Полный набор запускается после стабилизации исходников; сборка и тесты не выполняются одновременно. Затронутые инфраструктурным стартовым таймаутом контракты повторяются отдельно, без изменения кода или ослабления проверок.

Итоговое ревью имеет две независимые оси — Standards и Spec. Изменения доски и worker будут отдельными локальными коммитами; посторонняя .claude сохраняется.

### 5. Следующий кандидат: завершение run/resume в worker
Повторялись head observation → gates → aggregation evidence → settlement. Сохранены отдельные подготовка/start и восстановление/adoption; общая последовательность вынесена в finishRun без изменения Worker interface.

Добавлены 14 сценариев через runAttempt/resumeAttempt: успешные gates, отказ gate, сбой записи второго verdict, невалидный head, отсутствие reader, failed/cancelled run. Каждый проверяет durable report и повтор после settlement: head/gates/session/evidence не запускаются снова.

Обнаружен и воспроизведён дефект: при ошибке записи второго gate-result первый уже сохранён, но ссылка на него терялась в отчёте. Оба сценария gate-write-fail были красными. collectGateVerdicts теперь возвращает уже накопленные refs вместе с исходным кодом/сообщением отказа. Общий finishRun сохраняет их в failed report. Ошибка не превращается в успешную verification.

Для завершённой работы head читается один раз после runtime и до gates. Этот head пинует gates и передаётся settlement. Отсутствие reader сохраняет прежний pin; failed/cancelled не читают head и не запускают gates. Существующие fence/restart/worker-no-done проверки остаются активны.

Новые сценарии: 14/14 pass; целевой набор worker/restart/artifact/no-done: 38/38 pass. Логи worker-red.log, worker-green.log, worker-focused.log.

## Review Focus
- Чужой view и несогласованный placement отвергаются до изменения данных, независимо от stale revision.
- Legacy package-root exports и optional-поле остаются доступны.
- Сбой gates/write сохраняет все ранее записанные refs и приводит к failed settlement.
- Head читается один раз после runtime и до gates, не заменяется base checkout.
- Failed/cancelled и повторный resume завершённой попытки не запускают verification заново.

## Execution Ledger

### Task 1: Board consolidation
Files: core/src/{board.ts,board-resolve.ts,index.ts,board-compat.type-test.ts}; tests/board-resolver.test.mjs.
Consumes: DropIntent, BoardPlacement, OperationMeta. Produces: прежние root exports и общую внутреннюю валидацию.
- [x] Исследовать исходный diff, callers, exports, ADR и tests; сохранить snapshot.
- [x] Написать регрессии поведения и типов; воспроизвести красные проверки.
- [x] Сосредоточить проверки, сохранить legacy interface, убрать неиспользуемую подмену таблицы.
- [x] Выполнить typecheck и 75 целевых тестов.

### Task 2: Worker completion
Files: execution/src/worker.ts; tests/worker-flow.test.mjs.
Consumes: AttemptRunOutcome, SettlementInput и существующие ports. Produces: прежний Worker interface.
- [x] Проверить поведение обоих входов; воспроизвести потерю evidence при втором write.
- [x] Вынести finishRun, сохранить refs при отказе, выполнить 38 целевых тестов.

### Task 3: Final gates and independent review
- [x] Выполнить workspace gates на неизменных входах; сохранить логи и hashes.
- [x] Получить Standards/Spec review: обе оси — 0 замечаний; дополнительный guard также проверен Spec.
- [x] Отдельные локальные коммиты: board — 2408ef9; worker и этот отчёт — текущий коммит. .claude не изменена.
- [x] Дописать фактические итоговые результаты и ограничения ниже.

Ruling: сохраняется совместимость корня пакета; расположение исходного модуля — внутреннее, поскольку package.json экспортирует только ".". Удалённый незакоммиченный options-параметр не имел ни одного вызывающего. Reserved-код неоднозначности оставлен без гипотетического test hook.
Ruling: сбой второй записи verdict включён в срез worker, поскольку требование сохранения уже записанного evidence непосредственно относится к объединяемой завершающей последовательности и воспроизведено обоими входами.

## Фактическая проверка

- Node v24.20.0; pnpm 12.4.2 из локального Corepack cache.
- Полный workspace typecheck — PASS (typecheck.log).
- Полная workspace build, включая declarations и controller bundle — PASS (build.log).
- Smoke с отдельным тестовым home — PASS (smoke.log).
- Board focused — 75/75, worker focused — 38/38.
- Citation gate — PASS, scope=full; 59 существующих advisory на ссылки по номерам строк в документах плана.
- Ledger gate — PASS, scope=repository-only: 56 карточек, 0 расхождений, INDEX воспроизводим.
- Standards review — 0; Spec review — 0. Независимые reviewers изучали код read-only, результаты команд подтверждены основным агентом. Дополнительный Spec review подтвердил отказ legacy для смены состояния внутри колонки.
- Первый полный набор: 1740 tests, 1712 pass, 0 fail, 28 skip (375.2 s). Причина всех пропусков — стартовый probe bd version превысил 5000 ms. Повтор tests/beads-adapter.test.mjs и tests/beads-runner-launch.test.mjs с MYWORK_REQUIRE_BEADS=1: 81/81 pass, 0 fail, 0 skip (452.2 s). Все 28 пропущенных имён сопоставлены с успешными результатами повтора. Итоговое уникальное покрытие: 1740/1740 tests, падений и непроверенных пропусков нет. Исходники и лимиты не менялись. Логи: full-tests.log, beads-required.log, coverage-reconciliation.log.
- SHA-256 входов зафиксированы в .tmp/board-worker-refactor/source-manifest.json; все 7 исходников/тестов неизменны между целевыми проверками и финальным прогоном.

## Ограничения и совместимость

Node 22 отдельно не запускался. Живые LLM/runtime, пользовательский профиль, deployment и внешние потребители пакета не проверялись. Полный набор использует изолированные fixtures; smoke — отдельный home. Известное ограничение CAS metadata в Beads этим срезом не устранено.

Потребители legacy applyDropIntent, полагавшиеся на прежний ложный успех запроса смены состояния внутри одной зоны, теперь получат TASK_CONFLICT и должны использовать production resolver/command path. Корневые имена, optional fromZone и корректная перестановка сохранены. .claude не изменяется.

Все пункты текущего среза выполнены. Дальнейший рефакторинг требует отдельного обоснованного кандидата; этот срез не объявляет весь репозиторий свободным от техдолга.
