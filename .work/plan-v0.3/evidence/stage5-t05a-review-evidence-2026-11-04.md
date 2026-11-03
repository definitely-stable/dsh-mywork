# Stage 5 — T05-A: production-порт review evidence (2026-11-04)

## Пробел

Review path допускает ревью только по пакету сохранённых артефактов (`ReviewEvidenceInput`). Шов `reviewEvidence`, который этот пакет собирает, подставлялся только тестами. Поэтому у деплоя с изоляцией попыток review path не компоновался: `reviewPath.missing` содержал `evidence`. Ни одна строка `packages/**` не производит `diff` (design §6.4).

## Что сделано

`packages/controller/src/review-evidence.ts`, `createProductionReviewEvidence({ isolation, readHead, artifacts })`.

1. **Ссылки прогона.** Каждая ссылка из `artifactRefs` проверяется по хранилищу артефактов: артефакт сохранён, хэш совпадает, записан для этой попытки. Затем ссылки раскладываются по видам:
   - `worker-report` и `context-snapshot` — ровно по одной;
   - `checkpoint` — не больше одной;
   - `gate-result` — все.
2. **Diff.** Он строится из checkout'а попытки:
   - head читается тем же читателем, что у гейтов и пина воркера (`R-73`);
   - `reviewed.diffHash` — это `diffHash` git-порта между base регистрации и этим head, тот самый хэш, который `approveReview` перечитывает перед посадкой;
   - патч сохраняется как артефакт `diff` (`text/x-diff`). Его байты обязаны давать тот же sha256: checkout, сдвинутый между двумя чтениями, отказывается (`TASK_CONFLICT`, `worktree-moved`) и ничего не записывает;
   - id артефакта — `<attemptId>.diff.<16 hex хэша>`, так что повторная сборка того же изменения даёт тот же артефакт.
3. **Композиция.** `apply()` передаёт порт там, где есть изоляция. Хранилище артефактов разрешается на каждом вызове, потому что существует только пока контроллер лидирует.
4. **Диагностика.** С `diagnostics` строка пишет `review path composed` или `review path not composed (missing-seams): …`.

Отказы:
- нет хранилища — `ADAPTER_UNAVAILABLE` / `store-unavailable`;
- не сохранён — `artifact-not-stored`;
- другой хэш — `artifact-hash-mismatch`;
- чужая попытка — `artifact-foreign`;
- нет или больше одного обязательного вида — `CONTRACT_MISMATCH` с `kind` и `count`;
- нет регистрации worktree — отказ порта worktree как есть.

## Тесты

`tests/production-review-evidence.test.mjs`, на настоящем git:
- пакет из ссылок прогона и diff коммита попытки;
- head и хэш совпадают с перечитанными через git-порт;
- байты diff дают `reviewed.diffHash`;
- повторная сборка возвращает тот же артефакт;
- checkpoint попадает в пакет;
- каждый отказ из списка выше;
- git-порт, чей хэш не совпадает с патчем, — `worktree-moved`, и ни одного артефакта `diff` в базе.

`tests/apply-attempt-seams.test.mjs`:
- строка без изоляции пишет `review path not composed (missing-seams): evidence, isolation`;
- строка с изоляцией пишет `review path composed`.

**Negative control**, 6 из 6 красные:
- снятая проверка принадлежности попытке;
- снятая проверка хэша;
- снятый отказ при двух отчётах;
- снятый отказ при отсутствующем отчёте;
- снятая сверка байтов diff с хэшем;
- снятая передача порта в `apply()`.

## Не закрыто

- **`integrationAttention`.** Durable `HumanDecisionStore` (T07) существует, но в приложение не скомпонован. Каталог гейтов §28 (`HUMAN_GATES`: dependency-upgrade, schema-migration, security-change, release, production-access) не содержит гейта для конфликта интеграции, а таблица `human_decision` фиксирует гейты в CHECK. Носитель `decision()` требует решения по каталогу гейтов (ADR) и миграции с перестройкой таблицы; срок ответа тоже должен быть объявленной политикой, а не значением по умолчанию. Поэтому интегратор у строки пока не компонуется (`missing: attention`).
- **Отмена.** Сборка не принимает `AbortSignal`: у `ReviewEvidencePort` нет такого параметра.
- **Размер diff.** Он ограничен буфером git-раннера (`GIT_MAX_OUTPUT_BYTES`). Больший diff не собирается и отказывается.

## Проверки

- `corepack pnpm run check` на коммите среза: 1932/1932.

## Ревью (read-only, DeepSeek)

1. **Blocker: id diff-артефакта мог выйти за 64 символа ключа.** Для длинного id попытки `store.put` отказывал, и такая попытка не могла попасть на ревью. Теперь id строится как `reviewDiffArtifactId(attemptId, diffHash)` через `evidenceIdentifier` с полным хэшем, как у остальных артефактов прогона. Тест на id попытки длиной 45 и 64 символа.
2. **Major: approval получает worktree от вызывающего.** `approveReview` пересчитывает хэш по переданным `cwd` и `baseSha`, а review launch не сверяет их с регистрацией попытки. Поэтому «тот же хэш, что перечитывает approval» верно только при передаче своего checkout'а и base. Чужой base даёт `STALE_APPROVAL`, то есть отказ, а не ложное одобрение. **Открыто:** привязку делает runner ревьюера (T05-D), который строит worktree из регистрации. Формулировка в модуле исправлена.
3. **Minor: идемпотентность зависела от `correlationId`.** Повторная сборка под другой корреляцией получала `artifact-conflict`. Теперь конфликт перечитывается: diff этой попытки с теми же байтами — это тот же diff. Тест на сборку под другой корреляцией.
4. **Minor: `worktree-moved` не ловил сдвиг head.** Оба diff идут между явными коммитами. Теперь head читается повторно после патча, и несовпадение даёт отказ. Тест на head, который сдвигается между чтениями.
5. **Minor: сдерживание ошибок.** `worktrees.resolve`, `git.diffHash` и резолвер хранилища теперь внутри `try`. Испорченный хэш при `find` — `CONTRACT_MISMATCH` / `artifact-hash-mismatch`. Ошибки evidence при `put` — `CONTRACT_MISMATCH` с кодом в `reason`; `ADAPTER_UNAVAILABLE` остаётся только для недоступного хранилища или процесса.
6. **Minor: патч хранится в UTF-8.** `runGit` декодирует вывод как UTF-8, и `diffHash` хэширует ту же строку, так что хэши согласованы. Байты не-UTF-8 хранятся нормализованными. Записано в модуле. **Открыто:** git-порт, отдающий сырые байты.
7. **Question: checkpoint.** Ветка `checkpoint` проверена только инъецированной ссылкой: `AttemptRunReport.artifactRefs` прогона не несёт checkpoint. **Открыто.**

Добавлены тесты: артефакт без `attemptId` считается чужим; бросок `resolve`, `diffHash` и резолвера хранилища.

**Negative control**, красные (см. общий прогон ниже):
- снятое повторное чтение head;
- снятое восстановление после `artifact-conflict`;
- id без `evidenceIdentifier`.

Проверка: `corepack pnpm run check` 1937/1937 (второй раунд исправлений A2, C2 и review evidence вместе), rc.5 — PASS, 12 вердиктов. Negative control 10 из 10 красные; контроль гонки покраснел после того, как тест сделан детерминированным: в первой версии обе резолюции видели один каталог.
