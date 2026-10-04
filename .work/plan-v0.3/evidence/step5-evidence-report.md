# Шаг 5 · W-EVID — `readAttemptActivity` и его приёмка

- **Карточка**: `task-2` (исполнитель `evidence`, режим execute).
- **Слот**: W-EVID; владение по §10.6 плана: `packages/evidence/src/audit.ts` + `tests/audit-activity.test.mjs`.
- **Предмет**: замороженный интерфейс §10.2 (`runtime-composition-recovery.md`) поверх append-only Audit (§34), изоляция по workspace (§52), потребитель — детектор застреваний (§50).
- **Итог**: реализация прочитана по исходнику, **дефектов, требующих правки, не найдено** → `packages/evidence/src/audit.ts` не менялся; написан тест из 6 наборов с положительным и отрицательным контролем в каждом; все гейты карточки зелёные.
- **Статус**: `READY_FOR_REVIEW`.
- **Правки по ревью (F2 и дельта-прохода), 2026-10-04.** Добавлено ограничение §6.10: индекса по `attempt_id` нет, чтение — полный скан `audit_events` на каждом вызове. Ревизии этого отчёта: R1 (до правки; то, что читало независимое ревью) SHA256 (16 hex): B6ABC15462E7E0CA; R2 (правка F2) SHA256 (16 hex): B2F7AEC716A3FAB1; R3 SHA256 (16 hex): 893FD3495D65F612 (эта ревизия: уточнена формулировка об интервале тика — MINOR дельта-прохода). Дрейф заморозки кода нулевой: `packages/evidence/src/audit.ts` SHA256 (16 hex): 95E9EC45CA938E92 и `tests/audit-activity.test.mjs` SHA256 (16 hex): EE3706CD3B1A8075 — оба совпадают с R1 (§1 `runtime-composition-recovery-slice.md`).

Значение текущей ревизии невоспроизводимо «как есть»: файл содержит собственный хеш. R3 снят с этой же ревизии при 16 hex в этой самой строке, заменённых на 16 подчёркиваний (файл — UTF-8 без BOM, переводы строк LF); R1 и R2 — исторические значения тех ревизий, из этой ревизии не пересчитываются (правило применяется к R3). Пересчёт:

```powershell
$t = [IO.File]::ReadAllText('.work/plan-v0.3/evidence/step5-evidence-report.md') -replace 'R3 SHA256 \(16 hex\): [0-9A-F]{16}', 'R3 SHA256 (16 hex): ________________'
([BitConverter]::ToString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($t))) -replace '-','').Substring(0,16)
```

## 1. Сделано

1. Прочитан исходник: `packages/evidence/src/audit.ts` целиком (236 строк; рецензируемая область — 195–236), `packages/evidence/src/schema.ts` (таблица `audit_events`, триггеры `no_update`/`no_delete`/`no_replace`, STRICT, индекс `audit_events_workspace`), `packages/evidence/src/metadata.ts` (`readId`, `readCount`, `ID_PATTERN`, `MAX_ID_LENGTH`), `packages/storage/src/sql.ts` (`SqlReader` — `get`/`all` без `run`/`exec`), `packages/storage/src/store.ts` (`read` не оборачивает ошибки тела; `close`), `packages/contracts/src/ids.ts:54` (`WorkspaceId = string` — плейн-алиас, сигнатура §10.2 и §10.2-карточки совместимы), `.work/plan-v0.3/evidence/runtime-composition-recovery.md` §10.2, §10.6, §12–14.
2. Реализация проверена по 9 свойствам (раздел 4) — правок не потребовалось; файл остался ровно сидом Lead'а (`git diff --numstat HEAD` = `44/1` в `audit.ts`, `1/1` в `index.ts`; единственное удаление — строка type-import, в которую добавлен `SqlReader`).
3. Написан `tests/audit-activity.test.mjs` — 6 тестов, 363 строки; в каждом тесте положительный контроль (свойство действительно выполнено на данных, где оно наблюдаемо) и отрицательный контроль (вариант «наивной» реализации на этих же данных краснеет).
4. Прогнаны гейты карточки: typecheck пакета, пересборка `packages/evidence` под общим build-lock, точечный прогон, регрессия `tests/evidence.test.mjs`.
5. Собран этот отчёт. Полный набор тестов, `smoke` и мутационные проверки **не** запускались (запрещено карточкой — это гейт Lead'а).

## 2. Файлы

| Файл | Роль | Состояние |
|---|---|---|
| `packages/evidence/src/audit.ts` | владелец слота | **не изменялся мной**; SHA256 `95E9EC45CA938E92FB3E33EC2D9A7A40B673AD0A209B2B97830B786005133289`; в дереве — сид Lead'а (интерфейс `AttemptActivity` 195–201, `readAttemptActivity` 203–236) |
| `packages/evidence/src/index.ts` | зона Lead'а (barrel) | не касался; в дереве сид Lead'а: `readAttemptActivity` + `type AttemptActivity` в строке экспорта (`1/1`) |
| `tests/audit-activity.test.mjs` | новый файл слота | `??` (untracked), 6 тестов |
| `.work/plan-v0.3/evidence/step5-evidence-report.md` | этот отчёт | новый |
| `.tmp/step5-evidence-dsh-home/` | `DSH_HOME` этого набора (`scratchDshHome('step5-evidence')`) | создан, пуст (store открывается по явному пути) |
| `.tmp/step5/evidence/run-<id>/` | scratch-БД прогонов (`run-6CsTcp`, `run-deY6q9` — по 6 файлов `.sqlite`) | создаются `mkdtempSync`, как в `tests/lib/tmp-home.mjs` — ничего не удаляется, чтобы падение можно было рассмотреть |

## 3. Гейты: команда → exit → наблюдение

| № | Команда | exit | Наблюдение |
|---|---|---|---|
| 1 | `node node_modules\typescript\bin\tsc --noEmit -p packages\evidence\tsconfig.json` | 0 | пустой вывод; та же команда, что `typecheck` пакета |
| 2 | `node ..\..\scripts\with-build-lock.mjs build node ../../node_modules/tsdown/dist/run.mjs` (cwd `packages/evidence`) | 0 | tsdown v0.22.2 / rolldown v1.1.5; Cleaning 5 files; 4 файла, 587.69 kB; `lib\index.js` 74.72 kB; 27814 ms |
| 3 | `node --test --test-isolation=none tests/audit-activity.test.mjs` | 0 | `tests 6 / pass 6 / fail 0`, duration_ms 2817.8 |
| 4 | `node --test --test-isolation=none tests/evidence.test.mjs` | 0 | `tests 20 / pass 20 / fail 0`, duration_ms 707.9 |
| 5 | та же команда № 4, первая попытка | **1** | `domain tests: missing build output: packages/execution/lib/index.js` (`tests/lib/fixtures.mjs:35`) — **транзиент**: параллельная сборка соседнего слота очистила `packages/execution/lib`; после ожидания 40 с тот же прогон зелёный (см. ограничение 6) |
| 6 | `git diff --numstat HEAD -- packages/evidence/src/audit.ts packages/evidence/src/index.ts` | 0 | `44/1` и `1/1` — ровно сид Lead'а, никаких моих правок |
| 7 | `git status --porcelain -- tests/audit-activity.test.mjs` | 0 | `?? tests/audit-activity.test.mjs` |
| 8 | `node --input-type=module -e "…DatabaseSync(…, { readOnly: true })…"` на scratch-БД `two-attempts.sqlite` | 0 | наблюдение SQL, не мутация исходника: без `GROUP BY` запрос даёт **одну** строку `{"attempt_id":"A-2","last_event_at":9000}` (bare-column + `MAX`), с `GROUP BY` — две ожидаемые; в таблице 3 строки (обоснование контроля теста 2) |
| 9 | повторный `node --test --test-isolation=none tests/audit-activity.test.mjs` — финальный прогон, после того как сборки соседних слотов завершились (и ещё раз после правки только комментария в тесте) | 0 | `tests 6 / pass 6 / fail 0`; последний прогон duration_ms 2719.8 — тот же вердикт, что в № 3 |
| 10 | повторный `node --test --test-isolation=none tests/evidence.test.mjs` — тот же финальный прогон | 0 | `tests 20 / pass 20 / fail 0`, duration_ms 663.6 — тот же вердикт, что в № 4 |
| 11 | `git status --porcelain -- tests/audit-activity.test.mjs .work/plan-v0.3/evidence/step5-evidence-report.md packages/evidence/src` | 0 | `?? tests/audit-activity.test.mjs`, `?? …/step5-evidence-report.md`, ` M packages/evidence/src/{audit,index}.ts` — **мой вклад в `src` нулевой**, обе `M` равны сиду Lead'а (№ 6) |

Замечание к № 2: бандл **до** пересборки уже совпадал с рецензируемым исходником (сверка `lib/index.js:2946–2957` с `src/audit.ts:215–236` — тот же `WHERE`, тот же SQL, те же `String`/`Number`), поэтому зелёный прогон № 3 от 01:16 относится к текущему исходнику, а не к устаревшему артефакту. Пересборка № 2 выполнена всё равно — она же подтверждает, что артефакт, который читают тесты, производится из рецензируемого файла штатным путём.

## 4. Evidence по каждому свойству

| # | Свойство | Где в исходнике | Тест | Положительный контроль | Отрицательный контроль |
|---|---|---|---|---|---|
| 1 | Максимум по попытке, а не по журналу | `audit.ts:228` `MAX(occurred_at) … GROUP BY attempt_id` | 1 «several events of one attempt answer once…» | 3 события одной попытки → ровно `[{A-1, 5000}]` | `length === 1` (не 3); `notEqual(3000)` и `notEqual(1000)` — самая новая величина вставлена **первой**, последней вставлена средняя (порядок строк/вставки не выдаёт себя за MAX) |
| 2 | Нет кросс-учёта между попытками | там же | 2 «two attempts keep their own newest event…» | точное `deepEqual` двух записей `[{A-1, 4000}, {A-2, 9000}]` | на этих данных запрос **без** `GROUP BY` даёт одну строку (измерено, гейт № 8) → `deepEqual` краснеет; `A-2=9000` не попадает в `A-1`; `Set(attemptId).size === length` (попытка не задваивается) |
| 3 | Строки без `attempt_id` не становятся активностью | `audit.ts:220` `WHERE attempt_id IS NOT NULL` | 3 «events without an attempt never become activity…» | ровно `[{A-1, 2000}]` при 4 строках журнала | 3 строки без попытки **новее** (8 000 / 9 000 / 9 500): сними условие — появится фантомная запись с новейшим временем; `readAuditLog` видит все 4 (журнал не пуст); среди ответов нет `attemptId === 'null'`/`'undefined'` (ловушка `String(null)`) |
| 4 | Изоляция по workspace (§52) | `audit.ts:221–224` `AND workspace_id = ?` | 4 «the workspace filter keeps another workspace's attempts out…» | W-1 → `A-1/6000`, W-2 → `A-2/9000`, без фильтра → обе | без фильтра записей 2, с фильтром 1 (`notEqual` длин) — фильтр реально отсекает, а не отвечает пусто; W-3 → `[]` |
| 5 | Некорректный `workspaceId` отвергается | `readId` (`metadata.ts:106–118`), вызов `audit.ts:223` | 4 (тот же) | легитимные `W-1`/`W-2`/`W-3` приняты в том же тесте | `''`, `'has space'`, `'W/1'`, `'x'.repeat(65)`, `42`, `null` → `EvidenceError`/`invalid-input`; `'password=hunter2000'` → `secret-material` (тот же `readId`, что у `readAuditLog` — общее поведение, не новое правило); после всех отказов в журнале ровно 3 строки |
| 6 | Пустой журнал → `[]` | `audit.ts:225–235` | 5 «an empty journal answers with an empty list…» | после одной вставки тот же вызов даёт `[{A-1, 1000}]` (без фильтра и с фильтром) | `[]` не является «заглушкой»: тот же store, тот же вызов, данные появились → ответ изменился; `W-2` остаётся `[]`; журнал ровно 1 строка |
| 7 | Чтение не меняет журнал | тип `SqlReader` (`storage/src/sql.ts:36–50`, без `run`/`exec`); в теле — только `all` | 6 «the read issues one SELECT and leaves the append-only journal exactly as it was» | отпечаток `{rows: 3, high: 3}` (`count(*)` + `max(position)`) совпадает до и после **обеих** форм запроса (без фильтра и с `W-1`) | триггер `audit_events_no_update` после чтения по-прежнему отказывает `UPDATE` с `AUDIT_APPEND_ONLY_MARKER` — чтение не сняло гвард; точные числа строк также в тестах 4 и 5 |
| 8 | Один запрос на вызов (заморожено §10.2) | одна строка SQL, `audit.ts:226–230` | 6 (тот же) | инструментированный reader: **ровно 1** statement на вызов, ответ совпадает с ответом реального вызова | statement матчится `^\s*SELECT`, и в нём нет `INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER` |
| 9 | Readonly-контракт значения | `Object.freeze` — массив `audit.ts:225`, запись `audit.ts:231` | 1 | `Object.isFrozen(observed)` | `Object.isFrozen(observed[0])` |
| 10 | Совпадение с замороженным интерфейсом §10.2 | `audit.ts:215–218` — `(executor: SqlReader, workspaceId?: WorkspaceId): readonly AttemptActivity[]`; `WorkspaceId = string` | используется во всех 6 тестах через `@dsh-mywork/evidence` | `packages/evidence/lib/index.d.ts:477` после пересборки объявляет ту же сигнатуру | — (форма заморожена; любое расхождение ломает импорт всех тестов) |

## 5. Какая «наивная» реализация краснеет (аналитически; мутации не запускались)

| Вариант | Красный тест |
|---|---|
| нет `GROUP BY` (один ответ на журнал) | 2 (измерено: одна строка `A-2/9000` против ожидаемых двух) |
| «последняя строка» вместо `MAX` (по позиции) | 1 (`notEqual(3000)`; данные теста 1 подобраны так, что максимум вставлен первым, а последней вставлена средняя величина) |
| «первая строка» вместо `MAX` (по позиции) | 2 (`A-1` ответила бы `2000` при ожидаемых `4000`; в тесте 1 этот вариант неотличим от `MAX` — поэтому и существует тест 2) |
| строка на каждое событие (нет свёртки) | 1 (`length === 1`), 2 (`deepEqual` на две записи) |
| снят `attempt_id IS NOT NULL` | 3 (фантом `'null'` с новейшим временем 9 500) |
| фильтр workspace проигнорирован или применён не к тому столбцу | 4 (`length` без фильтра ≠ с фильтром) |
| `workspaceId` не валидируется (в т.ч. `null` как «без фильтра») | 4 (шесть значений → `invalid-input`) |
| функция всегда возвращает `[]` | 5 (после вставки ответ обязан стать непустым) |
| несколько statement'ов / любая запись | 6 (счётчик statement'ов; отпечаток журнала; триггер) |

## 6. Ограничения и что осталось непроверенным

1. **Полный набор и `smoke` не запускались** — по карточке это гейт Lead'а; здесь только точечный набор и регрессия `tests/evidence.test.mjs`.
2. **Мутационные проверки не запускались** — запрещены карточкой. Раздел 5 — разбор «какой тест покраснеет», а не измерение; одно утверждение из него (отсутствие `GROUP BY`) измерено read-only SQL-запросом на scratch-БД, см. гейт № 8.
3. **`lastEventAt` не перепроверяется как неотрицательное safe integer**, в отличие от `rowToRecord` (`readCount` для `position`/`occurred_at`). Достижимо только сырой записью мимо API: столбец `INTEGER NOT NULL` в STRICT-таблице, append-путь прогоняет `readCount`, а драйвер `node:sqlite` отвергает целые вне safe range. **Осознанно не чинил**: гвард превращал бы одну подложенную строку в отказ всего safety-тика детектора, тогда как §10.2 такого гварда не требует. Если Lead предпочтёт fail-closed, правка однострочная: `readCount({ lastEventAt: Number(row['last_event_at']) }, 'lastEventAt', 'attempt activity row')` + отдельный тест на подложенную строку (вне текущих 6).
4. **`String(row['attempt_id'])`** — коэрция значения столбца в текст; недостижима по тем же причинам, что и п. 3; оставлена, чтобы не менять ровно предписанный §10.2 запрос и семантику.
5. **Порядок ответа не обещан**: §10.2 его не фиксирует, `GROUP BY` его не гарантирует; тесты нормализуют ответ по `attemptId` и не закрепляют случайный порядок. Детектор §10.3 сортирует находки сам, так что потребителю порядок не нужен.
6. **Транзиентный красный из гейта № 5.** Первый прогон регрессии упал `exit 1` на `missing build output: packages/execution/lib/index.js`: параллельная сборка соседнего слота очистила `packages/execution/lib` ровно в момент импорта `tests/lib/fixtures.mjs` (сам план §13 запрещает подмену `packages/*/lib/**` во время прогона и сериализует только сборки). Дефект не шага и не теста: после ожидания 40 с прогон зелёный. Для гейта Lead'а это значит, что полный прогон надо запускать на остановленных сборках.
7. **`attempt_id`, встречающийся в двух workspace**, при чтении без фильтра схлопнется в одну группу — это ровно предписанный §10.2 запрос; в проекте `attemptId` уникален, и фильтр по workspace для потребителя (§50) доступен.
8. **Живой профиль не адресовался.** `DSH_HOME` пиннится `scratchDshHome('step5-evidence')` до импорта собранных бандлов, а `assertScratchHome()` вызывается при каждом открытии БД (`databasePath`); пути БД проверяются положительным утверждением «внутри `<repo>/.tmp/step5/evidence/`». Ограничение по существу: набор доказывает, что **он** не пишет в живой профиль, а не то, что туда не пишет кто-то другой.
9. **Свойства детектора (§10.3) здесь не проверяются** — это слот W-STALL; данный отчёт отвечает только за чтение активности.
10. **Индекса по `attempt_id` в `audit_events` нет — чтение идёт полным сканом.** Единственный индекс журнала — `audit_events_workspace ON audit_events(workspace_id, position)` (`packages/evidence/src/schema.ts:90`), поэтому `readAttemptActivity` (`GROUP BY attempt_id`) читает append-only таблицу целиком **на каждом вызове**, то есть на каждом safety-тике детектора (§50) — по таблице, которая только растёт. Осознанно **не** исправлено: индекс — это новая аллоцированная миграция, то есть срабатывание **R-63** и правка трёх пинов класса R-57, поимённо проверенных здесь: `scripts/smoke.mjs:184,188` (`MYWORK_DATABASE_MIGRATIONS.length + 5`, `slice(-5)` по именам), `tests/app-store.test.mjs:101,105` (`slice(-5)`: имена **и** версии), `tests/instance-migration.test.mjs:350` (имена аллокаций сверх канонической базы). Это выходит за объём шага, и дизайн называет границу сам (§14.9). **Триггер пересмотра:** первый замер, где скан стал заметен на тике (стоимость тика или рост журнала, различимые измерением); до него цена принята по умолчанию, а не измерена. Интервал задаётся политикой планировщика: `contracts/src/scheduler.ts:263` (дефолт 60 000 мс), спит на инжектированном `ClockPort` в `scheduler/src/service.ts:376-386`.

## 7. Статус

**READY_FOR_REVIEW** — `packages/evidence/src/audit.ts` прочитан и признан соответствующим §10.2 без правок; `tests/audit-activity.test.mjs` — 6/6 pass, `fail 0`; регрессия `tests/evidence.test.mjs` — 20/20 pass, `fail 0`; typecheck и пересборка пакета — exit 0. Баррель `packages/evidence/src/index.ts` (зона Lead'а) экспортирует `readAttemptActivity` и `AttemptActivity` — проверено использованием через `@dsh-mywork/evidence` во всех 6 тестах.
