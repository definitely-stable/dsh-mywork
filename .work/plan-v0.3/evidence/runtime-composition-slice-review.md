# Независимое ревью слайса «Runtime Composition: authority → источники»

Карточка: `task-10` (claim revision 1 → in_progress → completed). Режим: **review**, read-only.
Ревьюер не является автором ни одного из проверяемых файлов. Единственный созданный файл — этот.

---

## 1. Вердикт

**PASS WITH FINDINGS** — для ревизии замороженного набора Lead'а от 16:03: 14 файлов, `packages/controller/src/team-state.ts` = `AF83A26DC14885DE` (16:00:46), storage = `F6527B9754004E02` / `C96752E65318CD77` / `8BF2A42A79B703D7`, тесты = `5EF3A96AFE5B725B` / `E1B1E8EC1B16AB02`. Хеши сверены дважды — в 16:03:09 и повторно после всех прогонов: **14/14 без изменений**, вердикт относится к неподвижному дереву.

Контрактный обход полей полон (14/14 полей `SchedulerWorkspaceState`/`SchedulerAgent` доходят из DDL до возвращаемого значения, `NULL` ≠ `[]`, отсутствие ≠ дефолт), выдуманных дефолтов нет, fail-closed соблюдён (несобранный store → типизированный отказ, пустая таблица → `[]`, битая строка → отказ без пропуска), миграция аллоцирована и зарегистрирована корректно, barrel достижим в собранном `lib/index.js`, три сдвинутых утверждения минимальны и не ослабили проверку. Пять доработок в ответ на предыдущий вердикт проверены **по коду, а не по отчёту** (разбор — §3а): конфликт `:304-318` снят **переносом** отрицательного контроля на запись, а не ослаблением; ADR-004-чек стал достижимым (порядок вызовов); `read-failed` покрыт реальным отказом БД (`DROP TABLE`); `MyWorkStore.read` — то же соединение вне транзакции, frozen-поверхность `{get, all}`, закрытый store → `store-closed`; N4 устранён.

Итог: **0 BLOCKER, 0 MAJOR, 3 MINOR, 5 NIT.** Единственная новая находка против прошлого прохода — тест ADR-004 (M1, MINOR): код исправлен верно, но сама проверка не может упасть по той причине, ради которой написана. Главный пробел неизменен: **тестовые наборы не запускались, «зелёный слайс» не доказан** (§7).

История ревизий: ревью начато на ревизии A (`team-state.ts` 15:46:48), продолжалось на B/C (15:51:53); дрейф №2 (15:57:19 → 15:58:01 плюс правки `packages/storage`) отменил вердикт для B/C, после чего Lead заморозил набор из 14 файлов — вердикт выше относится к нему. Файлы, которых дрейф не коснулся (`team-state-schema.ts`, `scheduler-sources.ts`, `app.ts`, `index.ts`, `scheduler-sources.test.mjs`, `app-store.test.mjs`, `scheduler-state-projection.test.mjs`, `smoke.mjs`), сохранили те же хеши, поэтому их проверки из прошлого прохода действительны и здесь.

---

## 2. Ревизия под ревью и неподвижность дерева

**Финальная ревизия** — замороженный набор Lead'а от 16:03 (14 файлов). Хеши сверены в 16:03:09 (все 14 совпали с объявленными) и повторно после всех прогонов: **14/14 без изменений**.

| Файл | SHA256 (16 hex) | mtime |
|---|---|---|
| `packages/controller/src/team-state.ts` | `AF83A26DC14885DE` | 16:00:46 |
| `packages/controller/src/team-state-schema.ts` | `ED2913AD0CD0F54E` | 15:42:53 |
| `packages/controller/src/scheduler-sources.ts` | `864C81A2B00C461B` | 15:40:30 |
| `packages/controller/src/app.ts` | `E16FF8949A31ADEA` | 15:43:02 |
| `packages/controller/src/index.ts` | `D8F0BF2988DB546C` | 15:44:48 |
| `packages/storage/src/store.ts` | `F6527B9754004E02` | 15:56:41 |
| `packages/storage/src/sql.ts` | `C96752E65318CD77` | 15:56:16 |
| `packages/storage/src/index.ts` | `8BF2A42A79B703D7` | 15:56:51 |
| `tests/team-state.test.mjs` | `5EF3A96AFE5B725B` | 16:01:02 |
| `tests/storage/read-surface.test.mjs` | `E1B1E8EC1B16AB02` | 16:01:09 |
| `tests/scheduler-sources.test.mjs` | `2E7330CCC5240231` | 15:42:19 |
| `tests/app-store.test.mjs` | `122D0FA57A3A2565` | 15:42:31 |
| `tests/scheduler-state-projection.test.mjs` | `3931B628CF7BCEB1` | 15:42:34 |
| `scripts/smoke.mjs` | `E187D03A3BDD7B34` | 15:47:05 |

Процесс: `HEAD = 5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4`, 0 коммитов поверх базы, 0 stash-записей, `packages/contracts/**` не изменён; единственный изменённый JSON — леджер доски `.work/tasks/tasks.json` (зона `card-ledger`), не слайс.

Историческая часть (как дерево двигалось до заморозки) — §2.1–2.2 ниже; она сохранена как след протокола и на вердикт не влияет.

### 2.2 История: ревизии A/B/C (до финальной заморозки)

| Файл | Baseline 15:48 | Замороженная ревизия | Совпадение на финале |
|---|---|---|---|
| `packages/controller/src/team-state.ts` | `1D510F36CB70A334` (31669 B, 15:46:48) = **A** | `EC5047E9343F79BE` (37121 B, 15:51:53) = **B/C** | OK на 15:54; **дрейф №2 на 15:57** → `A5EB9513A693C4CB` → `EBBE3F29487CF94C` |
| `packages/controller/src/team-state-schema.ts` | `ED2913AD0CD0F54E` | `ED2913AD0CD0F54E` | OK |
| `packages/controller/src/scheduler-sources.ts` | `864C81A2B00C461B` | `864C81A2B00C461B` | OK |
| `packages/controller/src/app.ts` | `E16FF8949A31ADEA` | `E16FF8949A31ADEA` | OK |
| `packages/controller/src/index.ts` | `D8F0BF2988DB546C` | `D8F0BF2988DB546C` | OK |
| `tests/team-state.test.mjs` | `904B861E3C20F05C` (15:45:59) = **A** | `BDB1DA63B1CA2053` (15:52:22) = **B/C** | OK |
| `tests/scheduler-sources.test.mjs` | `2E7330CCC5240231` | `2E7330CCC5240231` | OK |
| `tests/app-store.test.mjs` | `122D0FA57A3A2565` | `122D0FA57A3A2565` | OK |
| `tests/scheduler-state-projection.test.mjs` | `3931B628CF7BCEB1` | `3931B628CF7BCEB1` | OK |
| `scripts/smoke.mjs` | `E187D03A3BDD7B34` | `E187D03A3BDD7B34` | OK |

### 2.3 История: дрейф №2 после заморозки B/C (зафиксирован 15:57–15:58, **закрыт** заморозкой 16:00–16:01)

| Момент | Файл | Было (заморозка) | Стало |
|---|---|---|---|
| 15:56:16 | `packages/storage/src/sql.ts` | файл **не входил** в замороженный набор | добавлен `export interface SqlReader` (:36), `SqlExecutor extends SqlReader` (:53) |
| 15:56:41 | `packages/storage/src/store.ts` | не входил | добавлен `read<T>(body: (reader: SqlReader) => T): T` (:83, реализация :235-238 = `assertOpen(); body(this.readSurface)`), поле `readSurface` (:166) |
| ~15:56 | `packages/storage/src/index.ts` | не входил | экспортирован `type SqlReader` (:101) |
| 15:57:19 | `packages/controller/src/team-state.ts` | `EC5047E9343F79BE` (37121 B) | `A5EB9513A693C4CB` (37010 B) |
| 15:58:01 | `packages/controller/src/team-state.ts` | — | `EBBE3F29487CF94C` — двинулся в третий раз, пока этот файл читался |
| — | `tests/team-state.test.mjs` | `BDB1DA63B1CA2053` (15:52:22) | **тот же хеш**: тест под новый дефолт не обновлялся |

Семантика дрейфа: дефолтный executor store'а переведён с `db.transaction` на `db.read` (`team-state.ts:134-149, 167, 232`) — чтение больше не берёт write-lock и больше **не отказывает** внутри уже открытой транзакции.

Статус конфликта: **закрыт в финальной ревизии** — отрицательный контроль перенесён на запись (`tests/team-state.test.mjs:329-347` и `tests/storage/read-surface.test.mjs:61-84`), а поверхность по умолчанию стала lock-free; проверено по коду и по новым тестам (разбор — §3а, п. 1). Прежняя формулировка «тест обязан упасть» относилась к ревизии 15:58 и больше не действует.

Инструментальные последствия (историческая пометка): прогоны `typecheck`/`build`/`smoke` от ~15:52 относились к ревизии до дрейфа и были признаны недействительными. **По финальной ревизии всё перепрогнано заново** — `node --check` ×2 → 0, typecheck storage → 0, build storage → 0 (88.38 kB + `.d.ts`/maps), typecheck controller → 0, build controller → 0 (647.96 kB), `smoke` → **exit 0**; подробности — §3.

Что в новой поверхности сделано верно (наблюдение для следующего прохода): `readTable` выполняет ровно **один** `SELECT`, а докстринг `MyWorkStore.read` (`store.ts:72-77`) предупреждает, что вне транзакции каждое утверждение — своя неявная read-транзакция и тело из нескольких утверждений может увидеть чужой коммит между ними; для этого читателя цена не наступает. Но прежний аргумент «`transaction-conflict` наблюдаем» пропадает: `NAMED_READ_FAILURES` становится достижим только через установленный вручную executor.

Границы ревизий по находкам: **M1, M2, M3, M4, N1, N2, N3** — обе ревизии A и B/C (указанные строки не правились T11); **ни одна находка не относится к ревизии A «до исправления»** — исправление read-пути (`team-state.ts:225-237`, `:249-293`) новых дефектов не внесло и мои выводы не задело. Отдельно: `readTable` теперь обёрнут `try/catch`, но **разбор строк остался вне `try`** (`:236`), поэтому отказ уровня строки по-прежнему приходит с `id` и `field` — проверено по коду и по тесту `:298`.

Инструментальная пометка: мой первый `build` (15:51:41) попал ровно в момент правки, поэтому в отчёте два прогона сборки — до и после 15:51:53; финальные артефакты относятся к замороженной ревизии.

---

## 3. Проверенные команды

| Команда | Exit | Наблюдение |
|---|---|---|
| `git rev-parse HEAD; git status --short` | 0 | `HEAD=5e67f532e1c8aa37b6b6a84d31a7c0ea647341b4`; 11 modified + 7 untracked, ровно набор слайса и документов плана |
| `Get-FileHash` по 14 файлам (baseline 15:48) | 0 | зафиксированы хеши/размеры/mtime; ими же доказан дрейф |
| `node --check` × 5: `tests/team-state.test.mjs`, `tests/scheduler-sources.test.mjs`, `tests/app-store.test.mjs`, `tests/scheduler-state-projection.test.mjs`, `scripts/smoke.mjs` | 0 ×5 | синтаксис всех новых и сдвинутых `.mjs` валиден |
| `corepack pnpm --filter @dsh-mywork/controller run typecheck` (ревизия A) | 0 | `tsc --noEmit` чист |
| `corepack pnpm --filter @dsh-mywork/controller run typecheck` (замороженная B/C) | 0 | `tsc --noEmit` чист по финальной ревизии |
| `corepack pnpm --filter @dsh-mywork/controller run build` (A) | 0 | `lib/index.js` 645025 B; 1 файл в `lib/`, per-module `lib/*.js` не производится |
| `corepack pnpm --filter @dsh-mywork/controller run build` ×2 (B/C) | 0 ×2 | 647102 B, SHA `49BC26A719C77F7F` оба раза → **сборка детерминирована**; совпадает с «647.10 kB» автора |
| `Select-String lib/index.js` — `export { … }` и 10 новых символов | 0 | все экспортируются: `createTeamStateStore`, `createWorkspaceSchedulerSource`, `createAgentSchedulerSource`, `createTeamStateMigration`, `TEAM_STATE_ALLOCATION_KEY`, `TEAM_STATE_SCHEMA_NAME`, `TEAM_WORKSPACE_TABLE`, `TEAM_AGENT_TABLE`, `TEAM_WORKSPACE_FIELDS`, `TEAM_AGENT_FIELDS` |
| `Select-String` по чужим бандлам: `MYWORK_MIGRATIONS`, `canonicalMigrations`, `EVIDENCE_MIGRATIONS`, `LEASE_MIGRATIONS`, `PLAN_MUTATION_MIGRATIONS`, `CLAIM_SAGA_MIGRATIONS`, `createSchedulerStateProjection`, `isControllerRuntimeError` | 0 | все импорты тестов существуют в собранных бандлах — тесты не падают на импорте |
| `node scripts/smoke.mjs` | **0** | `smoke: all steps passed`; контроллер монтируется в `.tmp/smoke-home`, набор из 4 аллоцированных миграций (включая `team-state`) применяется на реальной БД — то есть DDL со `STRICT` и два `CREATE TABLE` в одном `exec` исполняются |
| `git log --oneline 5e67f53..HEAD`; `git stash list` | 0 | 0 коммитов, 0 stash-записей — не закоммичено |
| `git status --short -- packages/contracts`; `… -- '*.json'` | 0 | 0 строк — контракты и манифесты не тронуты |
| Финальная сверка 10 хешей | 0 | `ALL_MATCH=True` |
| `Get-ChildItem C:\Users\Dmitry\.dsh` (только чтение, mtime) | 0 | свежие mtime — собственная служебная запись хоста (`dsh-usage`, `pet.json`), не слайс: исходники слайса не содержат `DSH_HOME`/`homedir`/`Dmitry`, а smoke сам выставляет `DSH_HOME=.tmp/smoke-home` (`scripts/smoke.mjs:55-58`) |

| `Get-FileHash` по 14 файлам финального набора (16:03:09) | 0 | все 14 совпали с объявленными Lead'ом |
| `node --check` × 2: `tests/team-state.test.mjs`, `tests/storage/read-surface.test.mjs` | 0 ×2 | синтаксис новых `.mjs` валиден |
| `corepack pnpm --filter @dsh-mywork/storage run typecheck` | 0 | `tsc --noEmit` чист по финальной ревизии |
| `corepack pnpm --filter @dsh-mywork/storage run build` | 0 | `lib/index.js` 88.38 kB + `index.d.ts`/maps; `isStorageError`, `openStore`, `canonicalMigrations`, `MYWORK_MIGRATIONS`, `StorageError` — все в списке экспорта бандла |
| `corepack pnpm --filter @dsh-mywork/controller run typecheck` (финал) | 0 | `tsc --noEmit` чист; импорт `SqlReader` из `@dsh-mywork/storage` резолвится |
| `corepack pnpm --filter @dsh-mywork/controller run build` (финал, после сборки storage) | 0 | `lib/index.js` 647.96 kB, SHA `253A188B5D4B41B2`; бандл **содержит** новую поверхность storage (`readSurface`, 3 вхождения) — значит controller собран поверх новой storage, порядок «сначала storage, потом controller» соблюдён |
| `node scripts/smoke.mjs` (финал) | **0** | `smoke: all steps passed`, 14 шагов, изолированный `.tmp/smoke-home`, миграция `team-state` применяется на реальной БД |
| `Get-FileHash` — финальная сверка 14 файлов после всех прогонов | 0 | **14/14 без изменений** — дерево под ревью не двигалось |
| `Select-String` по `packages/controller/lib/index.js` | 0 | экспорты `createTeamStateStore`, `createWorkspaceSchedulerSource`, `createAgentSchedulerSource`, `createTeamStateMigration`, `TEAM_STATE_ALLOCATION_KEY`, `TEAM_STATE_SCHEMA_NAME` на месте |

**Тестовые наборы не запускались ни одного** — по указанию владельца (`node --test` здесь к тому же падает на `spawn EPERM` без `--test-isolation=none`). См. §7.

---

## 3а. Проверка доработок, заявленных авторами (по коду, не по отчёту)

| Заявка | Что проверено | Результат |
|---|---|---|
| 1. Конфликт `:304-318` снят **переносом** контроля на запись, а не ослаблением | `tests/team-state.test.mjs:329-347` — чтение внутри открытой транзакции **обслуживается** (`insideTransaction.length === 1`), а вложенная **запись** по-прежнему даёт `StorageError('transaction-conflict')`; `tests/storage/read-surface.test.mjs:61-84` — то же плюс чтение видит незакоммиченную строку собственной транзакции; дополнительно параллельный писатель (`team-state.test.mjs:350-385`, `read-surface.test.mjs:109-142`) | **подтверждено**: отрицательный контроль не удалён, а перенесён; строгость даже выросла — появилось доказательство lock-free чтения под удержанным write-lock, которого раньше не было |
| 2. M1: ADR-004-чек идёт до closed-shape | `team-state.ts:708-719`: `requireObject` → цикл `IDENTITY_RUNTIME_FIELDS` (`:714-718`) → `requireClosed` (`:719`) | **код подтверждён** (порядок обратный, ветка достижима); тест `:387-401` этого не различает — см. M1 |
| 3. M2: `read-failed` покрыт реальным отказом | `tests/team-state.test.mjs:403-423`: `DROP TABLE team_workspace` → `state-unavailable`, `details.reason === 'read-failed'`, `cause !== undefined` | **подтверждено**, проверка различающая |
| 4. R-56: `MyWorkStore.read` | `packages/storage/src/store.ts:83` (сигнатура), `:175` (`Object.freeze({ get, all })`), `:235-238` (`assertOpen()` + `body(this.readSurface)`); `packages/storage/src/sql.ts:36` (`SqlReader`, только `get`/`all`), `:53` (`SqlExecutor extends SqlReader` — **аддитивно**, прежние потребители не задеты); `packages/storage/src/index.ts` — `SqlReader` в экспортах бандла; `team-state.ts:134-149, 167, 232` — дефолт `db.read`, шов сужен с `SqlExecutor` до `SqlReader` | **подтверждено**; поверхность действительно не даёт `run`/`exec`/`close` — закреплено `read-surface.test.mjs:86-107` по `Object.keys(reader).sort()` и `Object.isFrozen` |
| 5. N4 устранён | поиск `по владельцам` в `.work/plan-v0.3/README.md` → 0 совпадений | **подтверждено** |

**Цена, которую новая поверхность не устраняет (не дефект, свойство):** `readTable` делает **один** `SELECT`, поэтому предупреждение самого `MyWorkStore.read` (`store.ts:72-77`) — «тело из нескольких утверждений вне транзакции может увидеть чужой коммит между ними» — этого читателя не касается. Но `transaction-conflict` через **дефолт** больше не наблюдаем: он достижим только установкой `options.executor` с прежней семантикой (тест `:425-442`), то есть словарь причин сузился.

---

## 4. Findings

### M1 — MINOR · `tests/team-state.test.mjs:387-401` (код исправлен: `team-state.ts:701-719`)

**Что было (находка прошлого прохода):** цикл по `IDENTITY_RUNTIME_FIELDS` стоял **после** `requireClosed(IDENTITY_FIELDS)` и был недостижим.

**Что стало — проверено по порядку вызовов, а не по отчёту:** `agentIdentity` теперь делает `requireObject(requireDocument(…))` (`:708-713`), затем цикл ADR-004 (`:714-718`), и только потом `requireClosed` (`:719`). Порядок действительно обратный, ветка достижима, отказ приходит по имени `identity.sessionId`.

**Что осталось не так:** новый тест этого **не различает**. Он проверяет `code`, `details.id` и `details.field === 'identity.sessionId'` — но `requireClosed` отверг бы то же поле с **тем же** `details.field` (`refuse(at, \`${path}.${name}\`, …)` при `path = 'identity'`), тем же `source` и тем же `id`; различается только текст сообщения. Значит тест пройдёт и с удалённым циклом, то есть не может упасть по той причине, ради которой написан («refused as a runtime handle, not as one anonymous unknown field»). Минимальная правка — одна строка в предикате: `&& /is a runtime handle/.test(error.message)`.

### M2 — RESOLVED (был MINOR) · `team-state.ts:249-265` + `tests/team-state.test.mjs:403-423`

Ветка `read-failed` больше не пробел: тест `:403-423` роняет таблицу (`DROP TABLE team_workspace`) и требует `state-unavailable` с `details.reason === 'read-failed'` и непустым `cause`. Проверка **различающая**: без `try/catch` вокруг чтения здесь была бы сырая ошибка `node:sqlite`, предикат вернул бы `false` и тест упал бы. Дополнительно `:425-442` сохраняет `transaction-conflict` для установленного вручную executor'а (шов `options.executor` с прежней семантикой), поэтому весь словарь причин — `transaction-conflict | store-closed | read-failed` — теперь наблюдаем и покрыт.

### M3 — MINOR · `packages/controller/src/team-state-schema.ts:108,116` + `team-state.ts:578-579`

`ledgers` — `NOT NULL` JSON-колонка, но её содержимое по контракту (`packages/contracts/src/scheduler.ts:373-374`) есть **измеренное** потребление §30. Durable-производителя этого измерения в репозитории нет (это же зафиксировано как R-55 в `01-MASTER-PLAN.md` §16). Оценка честности: **дефекта в чтении нет** — ридер ничего не измеряет и ничего не подставляет; `NULL` невозможен, но и `[]` не читается как «потрачено ноль», потому что гейт §30 отказывает, когда для объявленного лимита не передан ledger (`packages/core/src/budget.ts:236`, `scope-not-measured` → `limit-unverifiable`), а если лимитов не объявлено вовсе, то и проверять нечего. Опасность лежит не в читателе, а в будущем писателе: `consumption: { tokens: {kind:'known', value: 0} }` неотличим от честного «измерено 0», и тогда гейт допустит расход. Что должно измениться, если владелец потребует измеренный источник: (1) `ledgers` перестаёт быть колонкой декларации и заполняется из владельца §30-леджера; (2) поскольку в контракте `SchedulerWorkspaceState.ledgers` — **обязательное** поле (`:374`), «не отдавать ledgers» нельзя: при отсутствии производителя строка обязана **не отдаваться вовсе** (типизированный отказ), а не отдаваться с `[]`; (3) либо контракт меняется отдельным слайсом — здесь и сейчас это запрещено (FREEZE §1.5). Решение — за владельцем, вместе с R-55.

### M4 — MINOR (проектная граница, правки кода не требует) · `team-state.ts:181-185, 219-237, 318-336`

Отказ построчный: одна нечитаемая строка (`rows.map(row => table.read(row))` без `try`, без `filter`, без `continue`) роняет **весь** снапшот источника, а не только себя. Обратная сторона: с вооружённым планировщиком одна битая декларация останавливает все тики, а не одну единицу работы; отдельного карантина строк и writer-слайса для починки ещё нет, поэтому лечится только SQL-правкой руками. Это осознанное решение FREEZE §4 («строка не отдаётся»), и оно **правильнее** пропуска (пропуск превратил бы «сломано» в «никто не объявлен» — то самое false-empty, против которого модуль и написан); информация для оператора полная — отказ называет источник, ключ строки и поле. Минимальная правка: ни одной в коде; одну строку о цене («отказ источника все-or-ничего») стоит дописать в R-55/эвиденс, чтобы это было решением владельца, а не побочным эффектом.

### N1 — NIT · `packages/controller/src/scheduler-sources.ts:58, 93`

`Object.freeze([...store.workspaces()])` копирует массив, который store и так отдаёт новым замороженным снимком на каждый вызов (`team-state.ts`, функция `deepFreeze`; тест `tests/team-state.test.mjs:286-305`), то есть на тик добавляется вторая аллокация массива без наблюдаемого эффекта. При этом копируются только **ссылки**: значения остаются объектами store, и гарантия «snapshot» у источника — уровне массива, а не значений (реальный store их глубоко замораживает, проекция дополнительно клонирует — `scheduler-state.ts:161-173`, поэтому сквозной путь безопасен). Минимальная правка: либо убрать spread (положиться на контракт store), либо оставить и дописать в комментарий, что владение значениями принадлежит store. Ответ на вопрос Lead'а: копия оправдана как заявление о владении, но не является несущей; сейчас она не тестируется на уровне значений — тест `scheduler-sources.test.mjs:199` сравнивает те же самые объекты.

### N2 — NIT · `tests/team-state.test.mjs:294-295, 302`

`assert.notEqual(first, second)` — нестрогое `!=`; для идентичности ссылок уместнее `notStrictEqual`. Работает (сравнение объектов — по ссылке), но намерение читается хуже.

### N3 — NIT · `tests/team-state.test.mjs:497-498`

`assert.equal(controller.TEAM_STATE_SCHEMA_NAME, 'team-state')` и то же для `TEAM_STATE_ALLOCATION_KEY` — пин константы против литерала. Не вакуумно (переименование упадёт), но слабее, чем проверка журнала строкой ниже; оставлено как есть.

### N4 — FIXED (был NIT) · `.work/plan-v0.3/README.md:68`

Обрывок старого текста («по владельцам (concurrency ceilings, …)») устранён Lead'ом: поиск `по владельцам` по файлу даёт 0 совпадений. Закрыто.

### N6 — NIT · `tests/storage/read-surface.test.mjs:52`

`assert.ok(names.length >= 1, 'the kernel journal is readable through the surface')` — проверка непустоты там, где ожидаемое число известно точно (`storage.MYWORK_MIGRATIONS.length`). Не вакуумно (пустой журнал упал бы), но слабее точного равенства; строка ниже (`count.total === names.length`) частично это компенсирует.

### N5 — NIT · `.work/plan-v0.3/evidence/r26-decomposition.md:141` против применённого текста

Эвиденс сам рекомендует при закрытии §18 «назвать пункт цитатой, а не номером» (счёт расходится: мастер — «п.6», red-team — «п.5»), а применённый текст использует номер «§12.4 п.5». Нумерация при этом сведена к п.5 согласованно по корпусу (`01-MASTER-PLAN.md:448,520`, `23-STEPS-quality.md:586,828,852`; «п.6» остаётся только в историческом `92-RED-TEAM.md:468`), поэтому это стилистическое расхождение с собственной рекомендацией, а не дефект факта.

---

## 5. Что проверено и сочтено корректным

### 5.1 Контрактный обход полей — 14/14 доходят до возвращаемого значения

`SchedulerWorkspaceState` (`packages/contracts/src/scheduler.ts:344-375`) → DDL `team_workspace` (`team-state-schema.ts:97-109`) → чтение (`team-state.ts:553-585`):

*Ссылки на строки в таблице ниже, где указана ревизия `EC5047E9343F79BE`, после дрейфа №2 сместились на +3…+4 строки; имена функций, порядок разбора и поведение сверены по коду финальной ревизии и не изменились.*

| Поле | Колонка / тип | Чтение | Что возвращается |
|---|---|---|---|
| `workspaceId` | `workspace_id TEXT NOT NULL PRIMARY KEY` | `requireText` (`:357-361`) | строка; пустая/пробельная — отказ |
| `enabled` | `enabled INTEGER NOT NULL CHECK (0,1)` | `requireStoredFlag` (`:375-379`) | **реальный `boolean`**; `0`→`false`, `1`→`true`; `undefined`/`2`/`'1'` — отказ, не `false` |
| `agentIds?` | `agent_ids TEXT` (nullable) | `optionalDocument`+`requireTextList` (`:503-512`) | `NULL` → поле **отсутствует** (`Object.hasOwn === false`); `'[]'` → `[]` — два разных факта |
| `root` | `root TEXT NOT NULL` | `requireText` | строка как объявлена |
| `harnessPolicy` | `CHECK IN (HARNESS_POLICIES)`, список собран из контракта (`:85`) | `requireOneOf(HARNESS_POLICIES)` | одно из трёх; значение вне словаря не проходит ни CHECK, ни ридер |
| `pools` | `pools TEXT NOT NULL` | `requireMap`→`poolLimits`, closed `['minActive','maxActive']` | `Readonly<Record<string,PoolLimits>>`; лишний ключ/пропущенное поле — отказ |
| `roles` | `roles TEXT NOT NULL` | `requireMap`→`roleLimits`, closed `['maxActive']` | `Readonly<Record<RoleId,RoleLimits>>`; ключ `__proto__` отвергнут (`:489`) |
| `limits?` | `limits TEXT` (nullable) | `optionalDocument`→`workspaceLimits` | `NULL` → отсутствует; `{maxWorkers:2}` → ровно `{maxWorkers:2}` (не `{maxWorkers:2,maxReviewers:0}`) |
| `scheduling?` | `scheduling TEXT` (nullable) | `optionalDocument`→`schedulingLimits` | `NULL` → отсутствует; `weight` дробный, `maxWorkers` целый |
| `budget` | `budget TEXT NOT NULL` | `budgetLimits` по `BUDGET_LIMIT_NAMES` | `Partial` — отсутствующий ключ **пропускается** (`budgetLimits`, `:631`), объявленный `0` сохраняется как `0` |
| `ledgers` | `ledgers TEXT NOT NULL` | `budgetLedgers` | массив `BudgetLedger`; `scope` только из `BudgetScope`; дубль scope → отказ (`budgetLedgers`, `:644`) |

`SchedulerAgent` (`:267-274`) → `team_agent` (`team-state-schema.ts:111-116`) → `agentFromRow` (`:829-850`): `identity` (closed `IDENTITY_FIELDS`, `id` сверен с ключом строки, `status` из `AGENT_INSTANCE_STATES`), `role` (closed `ROLE_FIELDS` → contract/strategy → закрытые словари `PERMISSIONS`, `REASONING_EFFORTS`), `blueprint` (closed `AGENT_BLUEPRINT_FIELDS`), плюс четыре перекрёстные сверки `roleId`/`blueprintId`/`blueprintRevision` (`:836-847`) — половина строки не отдаётся. Всё, что читается, приходит из строки: ни одно поле не выводится из конфигурации, часов, каталога или сессии.

### 5.2 Выдуманных дефолтов нет

Сплошной поиск по `team-state.ts`/`scheduler-sources.ts` (`??`, `||`, `Object.assign`, `DEFAULT_*`, `Object.create`, `= []`, `: []`, `= 0`, `= false`) дал 7 совпадений, и ни одно не подставляет значение вместо молчащего источника:

- `:167` `provided ?? (body => db.read(body))` — дефолт **механизма** (какой statement surface), не данных: та же БД, тот же единственный `SELECT`, `provided` провалидирован `TypeError`'ом (`:163-166`);
- `:265,267` `return 'read-failed'` — классификация причины отказа, не значение поля;
- `:160,380,415` — булевы проверки типов.

Отдельно: `optionalDocument` различает `null` («объявлено ничего») и `undefined` («колонки нет в строке» → отказ), опциональные поля собираются спредом `...(x === undefined ? {} : {x})` (`:563, 580, 581`), а не `??`-дефолтом. `||` не используется ни разу. В `app.ts:452-460` `options.schedulerStateSources?.workspaces ?? workspaceSource` подставляет **источник** при отсутствии опции — это композиция (та же строка уже была для `reviews` на HEAD), а не заполнение поля наблюдения.

### 5.3 Fail-closed соблюдён

| Ситуация | Требование FREEZE | Код | Вердикт |
|---|---|---|---|
| Store не собран | `ControllerRuntimeError('state-unavailable')` | `scheduler-sources.ts:46-52, 83-89`, `details.source` = `workspaces`/`agents`; `[]` вместо ошибки нет | ✔ (путь закреплён тестами обоих файлов) |
| Таблица пуста | `[]` | `readTable` возвращает результат `.map` по пустому массиву; закреплено тестом | ✔ |
| Строка нечитаема | отказ, не пропуск | `refuse()` — `never`; `rows.map(...)` вне `try`; ни `filter`, ни `continue`, ни `catch`, возвращающего значение, в модуле нет; отказ несёт `source`/`id`/`field` | ✔ |
| Store не может обслужить чтение | типизированный отказ | `readTable:230-235` → `unreadable()` → `state-unavailable` + `details.reason` ∈ `transaction-conflict`/`store-closed`/`read-failed` + `cause`; разбор строк остаётся **вне** `try` (`:236`), поэтому отказ уровня строки сохраняет `id`/`field` | ✔ (все три причины теперь покрыты тестами: `:403-423`, `:425-442`, `:444-460`) |
| Чтение под удержанным write-lock | не блокироваться и не падать | дефолт — `MyWorkStore.read` (`storage/src/store.ts:235-238`): то же соединение, без `BEGIN`, поверхность `{get, all}`; WAL — читатель не ждёт писателя | ✔ (закреплено `team-state.test.mjs:350-385` и `read-surface.test.mjs:109-142`) |
| `instances` | не подключён | `app.ts` не задаёт `sources.instances`; `missingSources()` = `['instances']` (`scheduler-state.ts:109-113`), текст-обоснование в `app.ts:449-460` | ✔ |

### 5.4 Миграция

`TEAM_STATE_SCHEMA_NAME = 'team-state'` и `TEAM_STATE_ALLOCATION_KEY = 'team-state'` (`team-state-schema.ts:35,43`); литерала `version: N` в файле нет — версия приходит в `createTeamStateMigration(version)` и валидируется `Number.isSafeInteger` + `>= 1` (`:127-132`); `name` миграции берётся из той же константы, поэтому дрейф «ключ аллокатора ↔ имя в журнале» невозможен by construction. Регистрация — последним элементом `ALLOCATED_MIGRATIONS` (`app.ts:161-168`), `adoptedAllocations` читает `journalName` из той же константы (`app.ts:181-187`), порядок аллокации не изменён, нумерация по-прежнему из книги (`myworkDatabaseMigrations`, `app.ts:198-203`). `adoptedAllocations` — map по имени, добавление элемента её не ломает; проверки `controller-lifecycle.test.mjs:122-130` и `allocator-recovery.test.mjs:262-277` выводят ожидания **из аллокатора**, а не из литералов, поэтому новая миграция их не ломает. DDL — два `CREATE TABLE … STRICT` в одном `exec`; `SqlExecutor.exec` делегирует `database.exec` (`packages/storage/src/sql.ts:112-114`), который принимает несколько стейтментов, и это подтверждено применением миграции на реальной БД в smoke.

### 5.5 Barrel и достижимость

`index.ts` ре-экспортирует store, константы схемы, фабрику миграции и **обе** фабрики источников одним срезом с модулями (правило «barrel движется одним шагом»). Собранный `lib/index.js` (tsdown, `clean: true`) — один файл, в `lib/` ровно одна запись; все 10 новых runtime-символов присутствуют в его `export { … }`, типовые (`TeamStateStore`, `TeamStateStoreOptions`) ожидаемо стёрты. Все символы, которые импортируют новые тесты (включая `storage.canonicalMigrations`, `evidence.EVIDENCE_MIGRATIONS`, `lease.LEASE_MIGRATIONS`, `planner.PLAN_MUTATION_MIGRATIONS`, `execution.CLAIM_SAGA_MIGRATIONS`, `createSchedulerStateProjection`, `isControllerRuntimeError`), есть в соответствующих бандлах — падения на импорте не будет; для storage проверено по списку экспорта (`isStorageError`, `openStore`, `canonicalMigrations`, `MYWORK_MIGRATIONS`, `StorageError`).

**Порядок сборки важен и соблюдён:** controller вшивает workspace-пакеты, поэтому storage собран первым, и в `packages/controller/lib/index.js` присутствует `readSurface` (3 вхождения) — новая поверхность чтения реально попала в контроллерный бандл, а не осталась в исходниках. Сборка детерминирована: два прогона `build` на одной ревизии дают один SHA (проверено и на этой, и на прошлой).

### 5.6 Три сдвинутых утверждения — минимальны и не ослабили проверку

- `tests/app-store.test.mjs:92,102`: список ключей аллокатора и имена последних миграций дополнены `'team-state'`, окно `slice(-3)` → `slice(-4)`, `Set.size 3 → 4`. Проверка осталась **точной** (сравнение полного списка с ожидаемым), версия по-прежнему берётся из аллокатора, литерал версии не вписан; окно и список согласованы (иначе сравнение 4 версий с 3 именами упало бы).
- `tests/scheduler-state-projection.test.mjs:203-224`: `missingSources` ожидается `['instances']` вместо `['instances','agents','workspaces']` — ровно цель слайса; остальные утверждения шага (`error.code`, `app.admissions === []`, `snapshot().running === false`) не тронуты, отказ по-прежнему требуется.
- `scripts/smoke.mjs:182-190`: `+3` → `+4`, `slice(-3)` → `slice(-4)`, в литерал имён добавлен `'team-state'`, текст сообщения обновлён. Тот же пин, что и в тесте, — без правки `pnpm run smoke` упал бы на числе миграций.

Ослабления вида «убрали обязательность вместо обновления» нет ни в одной из трёх правок; переписывания проверок вокруг не делалось. Третьего пина того же факта не нашлось: `controller-lifecycle.test.mjs:125-128` и `allocator-recovery.test.mjs:227,262-277` выводят ожидания из аллокатора/книги, а не из литералов.

### 5.7 Новые тесты в READING-режиме (запускать нельзя) — вакуумных утверждений нет, одно исключение (M1)

Проверено по каждому утверждению обоих новых файлов, на что оно может упасть:

- нет ни одной итерации по возможно пустой коллекции без контроля непустоты: циклы — только по фиксированным литералам (`[0,-1,1.5,NaN,…]` в `team-state.test.mjs:514`), а результаты чтения проверяются `deepEqual` против полного ожидаемого массива, то есть несовпадение длины падает;
- нет проверки экспортированной константы ею же: `:497-498` сравнивают константы с литералами (слабо, но не тавтологично), а рабочая проверка версии читает журнал (`:499-503`) — если `.find()` вернёт `undefined`, тест упадёт `TypeError`, а не пройдёт;
- различители настоящие: `deepEqual(observed, [две строки])` ловит и порядок, и полноту полей; `Object.hasOwn(agentIds|limits|scheduling) === false` ловит подстановку `[]`/`{}`; `notEqual(first[0], second[0])` ловит кеширование снимка; `deepEqual(emptyRoster.agentIds, [])` отличает `'[]'` от `NULL`; тест шва `:462-474` осмыслен только если установленная поверхность действительно ответила (в реальной БД строка есть, `[]` без неё не получится), плюс `calls === 1`; новые проверки чтения (`:329-385`, `read-surface.test.mjs:61-142`) различают именно то, что заявляют (отсутствие `BEGIN`, отсутствие отказа внутри открытой транзакции, ответ под удержанным write-lock); интеграционный тест `scheduler-sources.test.mjs:266-273` отделяет «порт собран, состояние недоступно» от «порт не собран» (`missingSources() === []`, затем отказ с `details.source === 'workspaces'`), а положительный контроль `:277-290` проверяет, что наблюдение равно ровно объявленным строкам и что `instances` остаётся пустым, а не выдуманным;
- **единственное найденное исключение — тест ADR-004 `team-state.test.mjs:387-401`**: он проходит и при удалённом цикле, то есть не различает два вида отказа (см. M1). Все остальные новые проверки различающие;
- `assert.throws` с валидатором-функцией использован везде, где проверяется форма отказа, и все валидаторы читают `details`/`cause`, а не факт «что-то брошено»;
- окружение: оба файла работают только в `.tmp/` (`team-state.test.mjs:46`, `scheduler-sources.test.mjs` — только двойники в памяти), живого профиля не касаются.

Найденные слабости тестов, не делающие их вакуумными, вынесены в N1/N2/N3/N6; M2 закрыт, M1 — единственное настоящее исключение (проверка не различает то, что заявляет).

### 5.8 Процесс

0 коммитов и 0 stash поверх `5e67f53`; `packages/contracts/**` не изменён, ни один `*.json` слайса не тронут (единственный изменённый JSON — леджер доски `.work/tasks/tasks.json`, зона `card-ledger`); изменённые/новые файлы совпадают с зоной слайса плюс документы плана; живой профиль не тронут (в исходниках слайса нет `DSH_HOME`/`homedir`, smoke пишет в `.tmp/smoke-home`); тестовые наборы не запускались ни мной, ни (по FREEZE §5.2) авторами. Леджер доски не изменялся мной: единственные обращения — `team_task_get`/`claim` по `task-10`.

---

## 6. Невоспроизводимые утверждения

1. **«Слайс зелёный»** — не воспроизводимо: тестовые наборы запускать запрещено, ни один из шести затронутых файлов тестов не исполнялся. Проверено только чтением, `node --check`, `typecheck`, `build` (storage и controller) и `smoke`.
2. **Утверждение FREEZE §2.5** о том, что пакет собирается в один `lib/index.js` и per-module `lib/*.js` не производится — **воспроизведено** (в `lib/` ровно одна запись), привожу как подтверждённое.
3. **Размеры бандлов** — воспроизведены независимо: на ревизии B/C `lib/index.js` контроллера был 647102 B (SHA `49BC26A719C77F7F`, совпало с «647.10 kB» автора); на финальной ревизии — 647.96 kB (SHA `253A188B5D4B41B2`), storage — 88.38 kB (SHA `4D7CF80A6A01F733`).
4. **Числа §17 мастер-плана о расходе кампании** (`3 349 391 576` токенов, 421 сессия, разбивка по workspace) — за пределами слайса, не проверял: это результат `task-4`, а не этого изменения.
5. **«R-26 закрыт, кроме §4.2»** и `гейт цитат PASS` — за пределами слайса; `scripts/check-plan-citations.mjs` я не запускал и построчную применённость шести пунктов не сверял (кроме §12.4, см. N5).
6. **«Store создаётся там же, где открывается БД»** — воспроизведено по коду (`app.ts:757` внутри `openController`, после `await openStore` с применёнными миграциями); отдельно отмечу, что `teamState` сбрасывается в `clearComposition` (`app.ts:577`), то есть после остановки лидерства источник снова отвечает `state-unavailable`, а не «объявлено-пусто».

---

## 7. Что осталось непроверенным и почему

1. **Главный пробел: тестовые наборы не запускались.** Ни `tests/team-state.test.mjs` (17 тестов), ни `tests/scheduler-sources.test.mjs` (10), ни новый `tests/storage/read-surface.test.mjs` (5), ни сдвинутые `app-store`/`scheduler-state-projection`, ни `controller-lifecycle`/`allocator-recovery` не исполнялись ни автором, ни мной. Поэтому «зелёный слайс» **не доказан**: доказано лишь, что файлы синтаксически валидны, типизируются, собираются в бандлы с нужными экспортами, а `smoke` (14 шагов, exit 0) проходит на изолированном доме. Не проверено поведение новых тестов на реальном `node:sqlite`: соответствие типов при вставке (`enabled`, `TEXT`-колонки), сценарий closed-store, и то, что `assert.throws` с валидатором-функцией принимает именно ожидаемую форму ошибки. Гейты §3 прогнаны **по финальной ревизии**, и её хеши после прогонов не изменились, — то есть непроверенным остаётся именно исполнение тестов, а не сборка и не типизация.
2. **Занятая или повреждённая БД вживую не проверялась.** Ветка `read-failed` покрыта тестом через `DROP TABLE`, но реальный `busy`/`lock-timeout` (для него нужен второй процесс, держащий блокировку дольше `busyTimeoutMs`) не воспроизводился. Также не проверено утверждение докстринга, что база без WAL не откроется, — `configure` это заявляет, но я его не воспроизводил.
3. **Сквозной прогон с непустыми таблицами** невозможен: writer-слайса нет, вооружения планировщика нет; проверена только связка «store → источник → проекция» на двойниках и на реальной пустой БД.
4. **`pnpm run check` целиком** не запускался (в него входят тестовые наборы) — судить о гейте репозитория по `smoke` + `typecheck` нельзя.
5. **Документы плана** (`01-MASTER-PLAN.md` §16/§17, `20/22/23/30-*`, `evidence/r26-decomposition.md`) проверялись только на процесс и на согласованность цитируемых номеров; их фактические утверждения и чужие зоны (`task-4`, `task-7`) я не верифицировал.
6. **Живой профиль**: проверка ограничена mtime верхнего уровня `C:\Users\Dmitry\.dsh`; отличить служебную запись хоста от гипотетической записи слайса по mtime нельзя — утверждение «профиль не тронут» опирается на то, что исходники слайса не содержат путей профиля, а `smoke` переопределяет `DSH_HOME` на `.tmp/smoke-home`.

---

*Ревьюер: `slice-reviewer` (task-10), режим review, read-only. Ни один проверяемый файл не редактировался; тестовые наборы не запускались; коммитов не делалось.*

---

## Постскриптум Lead'а — вне вердикта (2026-10-03, 16:10)

Вердикт выше принадлежит ревьюеру и относится к замороженной ревизии 16:00–16:01. Ниже — правка, внесённая **после** вердикта, чтобы след не разошёлся с деревом.

По находке **M1** (тест не отличает ветку ADR-004 от `requireClosed`) в `tests/team-state.test.mjs:387-401` добавлено одно утверждение — `&& /is a runtime handle/.test(error.message)`, с комментарием, зачем оно там. Строка сообщения проверена в коде: `packages/controller/src/team-state.ts:716` — `'is a runtime handle, and a durable identity never carries one (ADR-004, §13.4)'`.

- Прежний хеш файла: `5EF3A96AFE5B725B` (16:01:02, под ним вынесен вердикт).
- Новый хеш файла: `4E945DB4CDE8F761` (16:10:38).
- Прогон: `node --check tests/team-state.test.mjs` → exit 0. Тестовый набор по-прежнему **не запускался** (запрет владельца), поэтому различающая сила нового утверждения подтверждена чтением, а не прогоном.
- Остальные 13 файлов замороженного набора не менялись; двери `M3`, `M4`, `N1`, `N2`, `N3`, `N5`, `N6` оставлены как есть — они требуют решения владельца либо стилистические.

Правку внёс Lead, а не ревьюер: независимость вердикта это не затрагивает, но **эта одна строка вердиктом не покрыта** — при следующем проходе начинать с неё.

### Прогон тестов после вердикта (по отдельному указанию владельца «прогони»)

Главный пробел вердикта закрыт прогоном, и прогон немедленно нашёл дефект — но не в продукте:

1. `corepack pnpm -r run typecheck` → **0**; `corepack pnpm -r run build` → **0**; `node scripts/smoke.mjs` → **0**.
2. `node scripts/run-tests.mjs "tests/**/*.test.mjs"` → **tests 1092 / pass 1091 / fail 1 / skipped 0**, `TESTS_EXIT=1` (590 с). Падение — `tests/team-state.test.mjs:249` «a declared roster and limit set are read as declared, including an empty roster»: тест читал строки **по позиции**, а чтение отсортировано по `workspaceId`, и `W-empty-roster` сортируется раньше `W-stated`. Дефект теста, не store.
3. Правка (Lead): строки берутся по id через `Map`, а не по позиции. `node --test --test-isolation=none tests/team-state.test.mjs` → **tests 17 / pass 17 / fail 0**, exit 0.
4. Повторный полный прогон после правки: `node scripts/run-tests.mjs "tests/**/*.test.mjs"` → **tests 1092 / pass 1092 / fail 0 / skipped 0**, `TESTS_EXIT=0` (лог `.tmp/gate-final2.log`).

Что это меняет в вердикте: пункт «тестовые наборы не запускались» **снят** — слайс проверен прогоном. Что не меняет: сам вердикт остаётся вынесенным по замороженной ревизии и на неё опирается; два пост-вердиктных изменения (`tests/team-state.test.mjs` — M1 и порядок строк) вердиктом не покрыты и названы здесь явно.

*Lead: `lead`, правка после вердикта + полный прогон гейта, коммитов не делалось.*
