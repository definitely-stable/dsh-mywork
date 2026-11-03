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

- **`integrationAttention`.** Носителя эскалаций нет (`D14 HumanDecision` в репозитории не существует), поэтому интегратор у строки по-прежнему не компонуется (`missing: attention`).
- **Отмена.** Сборка не принимает `AbortSignal`: у `ReviewEvidencePort` нет такого параметра.
- **Размер diff.** Он ограничен буфером git-раннера (`GIT_MAX_OUTPUT_BYTES`). Больший diff не собирается и отказывается.
