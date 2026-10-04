# Приёмка отчётов этапа 4 — сверка на `acb9f1d` (шаг 6 кампании Runtime Composition, слот W-DOC)

- **Режим:** execute (автор документа), docs-only. Изменён ровно один файл — этот. `packages/**` не тронуты, коммитов нет, push нет, живой профиль `C:\Users\Dmitry\.dsh` и леджер доски не адресовались.
- **База:** `main` HEAD `acb9f1da543d1dfb0a828849b8d27c4a413dee2c` («chore(campaign): checkpoint the five runtime-composition slices») — коммит-чекпойнт слайсов шагов 1–5.
- **Что это за документ.** Это **состояние и доказательства**, а не приёмка. Приёмка принадлежит владельцу; слова «принято»/«done» здесь не выставляются ни одному отчёту. Всё, что ниже, — либо якорь `путь:строка` **на коммите** `acb9f1d`, либо команда с наблюдённым exit-кодом.
- **Правило доказательности.** Утверждение, которое я не проверил, помечено «не проверено» с причиной; утверждение, которое проверил не полностью, названо частично. Пункты, перенятые из отчётов без перепроверки, помечены как **пересказ** (и в этом документе их мало).

---

## 0. Метод, база и границы

### 0.1. Якоря читались из коммита, а не из рабочего дерева

Дерево на этом проходе **живое**: пока шла сверка, в него писал шаг 6.

| Команда | Exit | Наблюдение |
|---|---|---|
| `git rev-parse HEAD` | 0 | `acb9f1da543d1dfb0a828849b8d27c4a413dee2c` |
| `git status --short` (начало прохода, 11:32) | 0 | ровно одна строка: `?? .work/plan-v0.3/evidence/runtime-composition-worker.md` |
| `git status --short` (11:38, середина прохода) | 0 | ` M packages/controller/src/app.ts` (mtime 11:37:37), `?? packages/controller/src/attempt-launch.ts` (mtime 11:37:15) — **дрейф шага 6 в окне сверки** |

Поэтому все якоря и хеши ниже сняты через `git show acb9f1d:<путь>` / `git grep <шаблон> acb9f1d -- <путь>`, то есть из содержимого коммита. Рабочее дерево использовано ровно дважды и оба раза названо: (1) mtime файлов как след «кто и когда писал» (mtime — свойство рабочего дерева, не коммита); (2) дифф против чужой scratch-копии (`.tmp/step3-review/f1-proof/scripts/smoke.mjs`), побайтово совпавшей с закреплённым хешем.

Байтовая точность чтения блобов проверена отдельно: `Get-FileHash` извлечённого блоба `admission-routing.ts` = `20A60EB50D49D09E39D1CD29C39455EB7B085D5F97501F201A9025573687478F`, `Get-FileHash` того же файла в рабочем дереве — тот же; длины совпали (28 212 Б). Извлечение — `cmd /c "git show acb9f1d:<путь> > <файл>"`, без перекодирования PowerShell.

### 0.2. Воспроизводимость этого прохода

Скрипты сверки лежат в `.tmp/w-doc/` (`check-anchors.ps1`, `hashes.ps1`, `evidence-run.ps1`, `inspect-tasks.mjs`) — `.tmp/` в `.gitignore` (`.gitignore:5`), то есть **артефакты этого прохода эфемерны**: после чистки `.tmp` доказательства придётся собирать заново. Одна из опор — чужая scratch-копия ревьюера (`.tmp/step3-review/f1-proof/`), и она по той же причине исчезаема; это названо здесь явно, потому что от неё зависит §3.

Приложенный набор команд и их exit-коды — §8.

### 0.3. Что НЕ проверялось и почему (сводно; повторы по тексту опущены)

1. **Тестовые наборы не перезапускались** (ни точечные, ни полный). Причина: в дереве параллельно работают четыре сессии шага 6, идёт правка `packages/controller/src/app.ts`, следом — пересборки бандлов; прогон тестов на движущемся дереве даёт не результат, а шум, и сам мешает чужим сборкам. Поэтому числа вида `28/28`, `1268/1268`, `1139/1139` ниже — **числа отчётов, не мои измерения**; мои измерения — исходники, хеши и структурные проверки.
2. **`typecheck` / `build` не запускались** — по той же причине (`build` перезаписывает `packages/*/lib/**`, которые читают чужие прогоны).
3. **Бандлы (`packages/*/lib/index.js`) не проверялись вовсе**: `git ls-tree -r --name-only acb9f1d -- packages/controller/lib` → **пусто** (каталог в `.gitignore:17`), и любой закреплённый отчётом хеш бандла на коммите не существует. Все закреплённые хеши бандлов — **не проверены**.
4. **Живой профиль, живой леджер доски, `C:\Users\Dmitry\.dsh`** — не адресовались (мандат слота). Следствие: триггер D19 «после этапа 4 в леджере появится `attemptId`» **не проверялся по живому леджеру**; проверено только, что корпус не фиксирует его срабатывание.
5. **Дизайн-отчёты** (`runtime-composition-{authority,instances,arming,admission,recovery}.md`) читались по заголовкам и точечным якорям, не целиком; их внутренние вердикты дизайн-прохода пересказаны только там, где я прочитал строку вердикта.
6. **Мутационные кампании отчётов не переигрывались.** Проверялось, что гварды/правки, которые мутации «держали», присутствуют в исходнике на `acb9f1d` (это слабее мутации и названо как слабее).

---

## 1. Инвентарь: что относится к «этапу 4» и в каком статусе

«Этап 4» мастер-плана — «Конвейер исполнения» (`01-MASTER-PLAN.md:197-201`), гейт — сквозной сценарий карточка→попытка→гейты→review→интеграция→`done` (`:200`). В корпусе он представлен **двумя волнами**: приземление 2026-09-28 (карточки MW-021…MW-028) и кампания **Runtime Composition** 2026-10-03/04 (шаги 1–5, продолжение того же этапа; реестр §16 числит R-42 за «этап 4 / Runtime Composition», `01-MASTER-PLAN.md:541`).

### 1.1. Волна 2026-09-28 (приземление этапа 4)

| Отчёт | Статус | Ревью | Ключевое |
|---|---|---|---|
| `evidence/stage4-build-gate.md` | `READY_FOR_REVIEW` (`:3`) | — | install/сборка/smoke/полный набор; 9 красных наборов в чужих зонах (§6), §9.2 — по сообщениям владельцев, автором не перепроверялись |
| `evidence/stage4-landing-gate.md` | гейт Lead'а, дата 2026-09-28 | независимое ревью дельты + verify-fixes (`:46-49`) | «все отчёты в статусе READY_FOR_REVIEW» (`:39`); «композиция не построена» (`:37`); список открытых остатков (`:40`) |
| `evidence/runtime-review-automation-invariant.md` | статусных строк нет | R-42 закрыт записью (`01-MASTER-PLAN.md:541`) | регрессии `tests/review-staleness.test.mjs`, `tests/review-reject.test.mjs` существуют на `acb9f1d` (см. §2.6) |

### 1.2. Волна Runtime Composition (шаги 1–5)

| Шаг | Дизайн | Отчёт исполнения | Статус отчёта | Независимое ревью |
|---|---|---|---|---|
| 1. authority → источники | `runtime-composition-authority.md` (falsify, вердикт `:13` «ЧАСТИЧНО ОПРОВЕРГНУТО») | отдельного «slice»-отчёта нет; предмет ревью — замороженный набор Lead'а | — | `runtime-composition-slice-review.md`: **PASS WITH FINDINGS** (`:10`), 0 BLOCKER / 0 MAJOR / 3 MINOR / 5 NIT (`:14`) |
| 2. `instances` + `ResourceState` | `runtime-composition-instances.md` | `runtime-composition-instances-slice.md` | `READY_FOR_REVIEW` (`:9`, `:276`) | `runtime-composition-instances-review.md`: **PASS WITH FINDINGS** (`:13`) → дельта `FIXES VERIFIED` (`:149`) |
| 3. Вооружение планировщика | `runtime-composition-arming.md` | `runtime-composition-arming-slice.md` | `READY_FOR_REVIEW` (`:11`, `:351`) | `runtime-composition-arming-review.md`: **PASS WITH FINDINGS** (`:25`), 1 MAJOR (F1) → дельта `FIXES VERIFIED` (`:213`) |
| 4. Адмиссия | `runtime-composition-admission.md` | `runtime-composition-admission-slice.md` | `READY_FOR_REVIEW` (`:7`, `:240`) | `runtime-composition-admission-review.md`: **PASS WITH FINDINGS** (`:9`) → дельта `FIXES VERIFIED` (`:128`) |
| 5. Восстановление и застревания | `runtime-composition-recovery.md` | `runtime-composition-recovery-slice.md` + пять отчётов слотов | `READY_FOR_REVIEW` (слайс `:7`; слоты: `step5-recon-report.md:6`, `step5-life-report.md:4`, `step5-stall-report.md:4`, `step5-late-report.md:4`, `step5-evidence-report.md:7`) | `runtime-composition-recovery-review.md`: **PASS WITH FINDINGS** (`:9`, 3 MINOR + 2 NIT) → дельта `FIXES PARTIALLY VERIFIED` (`:119`) → R3 `FIXES VERIFIED` (`:179`) |
| 6. Воркер в продакшене | `runtime-composition-worker.md` (**untracked**, шаг 6 в работе) | — | — | — |

**Ни один отчёт в корпусе не несёт статуса «принят»/`DONE`.** Вердикты ревью — доказательство для владельца, не статус (это же правило записано и в самих вердиктах, напр. `runtime-composition-recovery-review.md:9`).

---

## 2. Что подтверждено на `acb9f1d` — по отчётам

Ниже — по каждому отчёту: что именно я перепроверил, чем, и что осталось непроверенным.

### 2.1. Шаг 1 — «authority → источники» и его ревью

Перепроверено **по исходнику коммита**:

| Утверждение отчёта/ревью | Якорь на `acb9f1d` | Чем проверено |
|---|---|---|
| Замороженный набор ревью не сдвинулся | `packages/controller/src/team-state.ts` = `AF83A26DC14885DE` | `hashes.ps1` → **SAME** (совпал с хешем заморозки `runtime-composition-slice-review.md:10`) |
| `storage` публикует lock-free поверхность чтения (R-56) — то, из-за отсутствия чего ревью ставило оговорку | `packages/storage/src/store.ts:41` `export interface MyWorkStore {`, `:60` «Read the database **without opening a transaction** (R-56)» | `check-anchors.ps1` → 2× OK |
| Пост-вердиктная правка M1 (предикат различает ветку ADR-004 и `requireClosed`) присутствует | `tests/team-state.test.mjs` — совпадение `is a runtime handle` | `evidence-run.ps1` → exit 0 |
| Постскриптум Lead'а закрыл главный пробел вердикта («наборы не запускались»): полный прогон 1092/1092 после правки теста, и два пост-вердиктных изменения вердиктом не покрыты | `runtime-composition-slice-review.md:301-310` (в частности `:310`: «два пост-вердиктных изменения … вердиктом не покрыты и названы здесь явно») | прочитано по якорю |

**Остаётся долгом этого отчёта** (`runtime-composition-slice-review.md:297`): двери **M3** (`ledgers` — `NOT NULL` JSON-колонка без производителя §30-измерения), **M4** (отказ источника «всё-или-ничего»), а также **N1, N2, N3, N5, N6** «оставлены как есть — они требуют решения владельца либо стилистические». M3 связана с **R-55** (`01-MASTER-PLAN.md:559`) и на `acb9f1d` не закрыта: решение владельца — «`controller` остаётся временным домом с планом переезда и триггером».

**Не проверено:** 14 полей контрактного обхода и fail-closed-поведение (это проверялось ревьюерами по исходнику; я перепроверил только сам факт существования read-поверхности).

### 2.2. Шаг 2 — `instances` / `ResourceState` / durable-привязка

| Утверждение | Якорь на `acb9f1d` | Проверка |
|---|---|---|
| Миграция и таблица привязки живы | `packages/controller/src/instance-binding-schema.ts:45` `INSTANCE_BINDING_SCHEMA_NAME = 'instance-binding'`, `:56` `INSTANCE_BINDING_TABLE = 'runtime_binding'`, `:114` `createInstanceBindingMigration` | `check-anchors.ps1` → OK |
| Производитель `ResourceState` назван в модуле | `packages/controller/src/instance-binding.ts:134` `RESOURCE_STATE_PRODUCERS`, `:335` `createInstanceBindingStore(` | `check-anchors.ps1` → OK |
| Пины числа аллокаций класса R-57 все ещё ждут **пяти** аллоцированных миграций | `scripts/smoke.mjs:184` `MYWORK_DATABASE_MIGRATIONS.length + 5`, `:188` `slice(-5) … ['background-job','artifact-retention','review-claim','team-state','instance-binding']`; `tests/app-store.test.mjs:101` `slice(-5)`; `tests/instance-migration.test.mjs:350` | `check-anchors.ps1` → OK × 4 |
| Отчёт §4bis несёт **финальные** хеши и они совпадают с моим независимым замером | `runtime-composition-instances-slice.md:131` — `scheduler-sources.ts` = `03E9621742FB5DBA` (17:59:02); `:145` — `tests/instance-migration.test.mjs` = `FC7031ABC4F85E97` | `hashes.ps1`: lf-хеши на `acb9f1d` — те же (`03E9621742FB5DBA`, `FC7031ABC4F85E97`) |
| Находки дельта-прохода **закрыты в самом артефакте** | N1 — `:258` «N1 (второй проход) … **исправлено** в этом файле»; N2 — `scheduler-sources.ts:143` «the price of a second read is **a few lock-free statements** — the open binding rows, the declared team, and one enumeration of the platform's live sessions» | прочитано по якорю / `check-anchors.ps1` → OK |
| Гейт отчёта (числа) | `:158` — R2 `tests 1139 / pass 1139 / fail 0`, R1 `1138/1138`; `:247` — `1138/1138` как предмет ревью | **не проверено** (наборы не перезапускались) |

**Что сдвинулось после ревью:** `scheduler-sources.ts` изменился правкой N2 в 17:59:02 (mtime рабочего дерева; хеш именно этой ревизии закреплён в §4bis). Хеш, закреплённый ревьюером в `runtime-composition-instances-review.md:193` (`A90CF0DE4985B424`, 17:48:37), — **предыдущая** ревизия; на `acb9f1d` он не воспроизводится ни в LF-, ни в CRLF-форме, и это ожидаемо, а не расхождение.

### 2.3. Шаг 3 — вооружение планировщика

| Утверждение | Якорь на `acb9f1d` | Проверка |
|---|---|---|
| Анкер `scheduler-events.ts:6` после правки F3 ведёт на `service.ts:511-527` | `packages/controller/src/scheduler-events.ts:6` содержит `packages/scheduler/src/service.ts:511-527` | `check-anchors.ps1` → OK |
| `requireKick` объявлен на `:512`, проверка события — на `:520` | `packages/scheduler/src/service.ts:512` `function requireKick(kick: SchedulerKick)…`, `:520` `if (kick.event === undefined \|\| !SCHEDULER_EVENT_TYPES.includes(kick.event))` | `check-anchors.ps1` → OK × 2 |
| NIT-правка (`scheduler-arming.ts:230-232`) на месте | `:232` `lastRefreshError = undefined` в ветке стража `incomplete-observation` | прочитано по якорю |
| F1 (MAJOR) закрыт: smoke содержит утверждение «the arming states its own outcome exactly once» (`:256`), старого текста в файле нет | `scripts/smoke.mjs:226`, `:233-269` | `evidence-run.ps1`: `exactly once` → exit 0; `the arming states its transitions` → **exit 1** (нет совпадений) |
| F2 (MINOR) закрыт: контроль предела стал равенством | `tests/scheduler-arming-catalog.test.mjs:401-403` `assert.equal(sleepsWhenRetired, FAILURE_LIMIT - 1, …)`; там же комментарий «An equality, not a ceiling…» | прочитано по якорю |
| ДF2 закрыт: тест **называет артефакт**, который надо мутировать | `tests/scheduler-arming-catalog.test.mjs:78-88` — «the effective default lives in `packages/controller/lib/index.js` — the same constant in `packages/scheduler/lib/index.js` is not the one this row runs … (measured during the delta review, finding ДF2)» | `evidence-run.ps1`: `packages/controller/lib/index.js` в файле → exit 0 |
| Класс R-58 (smoke пинит семейства, а не число) сохранён | `scripts/smoke.mjs:233-269` — `familyOf`, `countOf('mount'|'reconcile'|'stop')`, порядок | прочитано по якорю |

**Остаётся долгом** (ДF1, MINOR, сторона **отчёта**): `runtime-composition-arming-slice.md` до сих пор цитирует снятый текст отказа — **3 совпадения** «the arming states its transitions on the same channel» (строки `:159`, `:160`, `:225`; в `:328` тот же отчёт цитирует уже правильный текст). Минимальная правка ДF1 — заменить цитату на «the arming states its own outcome exactly once». Кодовая сторона ДF1 (комментарий `scripts/smoke.mjs:226`) исправлена (§3).

**Не проверено:** 92 точечных теста и полный набор (не перезапускались); хеши бандлов `packages/controller/lib/index.js` (не в коммите).

### 2.4. Шаг 4 — адмиссия

| Утверждение | Якорь на `acb9f1d` | Проверка |
|---|---|---|
| F-1 закрыт: запись исхода не может провалить тик | `packages/controller/src/admission-routing.ts:639-644` — `try { record(admission, plan, decision) } catch { /* Deliberately empty */ }` | `evidence-run.ps1`: `record(admission, plan, decision)` → exit 0; строки прочитаны |
| Δ-N1 закрыт: проза разводит «часы/кольцо/счётчики» и «мёртвый поток» | `:621-637` — «a **clock** … loses the record entirely … a **diagnostic stream** that is gone (EPIPE) loses only the line» | прочитано по якорю |
| Диагностическая запись стоит в `record` | `:606` `if (diagnostics) process.stderr.write(...)` | `check-anchors.ps1` → OK |
| Опция `attemptLeaseMs` доходит до композиции | `packages/controller/src/app.ts:669` `leaseMs: options.attemptLeaseMs ?? DEFAULT_ATTEMPT_LEASE_MS`; объявление `:337` | `check-anchors.ps1` → OK (`:669`) |
| Пробел покрытия Lead'а (`attemptLeaseMs`) закрыт не вакуумным тестом | `tests/admission-gate.test.mjs:539` `lease_expires_at: START_MS + CONFIGURED_LEASE_MS` | `check-anchors.ps1` → OK; **числа теста (2/2) не перезапускались** |
| R-60: дневной потолок снят из кода | `git grep -c DAILY_RUN_CEILING acb9f1d -- scripts` → **exit 1** (0 совпадений); пины литералов на месте — `scripts/run-counter.mjs:868` (`EXIT_OK === 0`), `:900` (`refused.status === 3`) | `evidence-run.ps1` + `check-anchors.ps1` |
| Ссылка F-2 больше не указывает строкой в мастер-план | в `runtime-composition-admission.md` и `-slice.md` — 0 совпадений шаблона `01-MASTER-PLAN\.md:[0-9]` (это заявление дельты `:157`; я его **не воспроизводил**) | **не проверено** |

**Что сдвинулось после ревью:** сам `admission-routing.ts` — правка Δ-N1 (и, судя по +2 строкам, только она): закреплённый дельтой хеш `2B96B30961B76691` на `acb9f1d` не воспроизводится (сейчас `20A60EB50D49D09E`), а якорь `process.stderr.write` переехал `:604` → `:606`. Вызов `record(...)` стоит на `:640` — таблица анкеров дельты (`record :571`) к этой ревизии больше не относится.

**Не проверено:** наборы `admission-routing` 28/30, `gate` 2, `idempotency` 3, `containment` 4, `run-counter-defaults` 5 (не перезапускались); обе мутации на бандле (бандл не в коммите).

### 2.5. Шаг 5 — восстановление и застревания

| Утверждение | Якорь на `acb9f1d` | Проверка |
|---|---|---|
| Модули шага на месте | `packages/execution/src/reconcile.ts`, `packages/execution/src/stall.ts`, `packages/evidence/src/audit.ts` | `git ls-tree` → существуют |
| `readAttemptActivity` — агрегат по `attempt_id` | `packages/evidence/src/audit.ts:215` объявление, `:228` `SELECT attempt_id, MAX(occurred_at) AS last_event_at FROM audit_events … GROUP BY attempt_id` | `evidence-run.ps1` (`MAX(occurred_at)` → exit 0) + чтение |
| F2 (индекса по `attempt_id` нет, чтение — полный скан) **воспроизводится** | `packages/evidence/src/schema.ts:63` и `:90` — ровно два `CREATE INDEX`, журнальный — `audit_events_workspace ON audit_events(workspace_id, position)` | прочитано по якорю |
| Пины класса R-57, названные отчётом `step5-evidence-report.md:94` | `scripts/smoke.mjs:184`, `:188`; `tests/app-store.test.mjs:101`; `tests/instance-migration.test.mjs:350` | `check-anchors.ps1` → OK × 3 + `:188` |
| R3-правка (каденс safety-тика назван правильно) | `step5-evidence-report.md:94` — «Интервал задаётся политикой планировщика: `contracts/src/scheduler.ts:263` (дефолт 60 000 мс), спит на инжектированном `ClockPort` в `scheduler/src/service.ts:376-386`»; якоря: `scheduler.ts:254` `reconcileIntervalMs`, `:263` `60_000`; `service.ts:376` `reconcileLoop`, `:386` `clock.sleep(this.policy.reconcileIntervalMs, …)` | `check-anchors.ps1` → OK × 4 + чтение строки отчёта |
| Цепочка до детектора в `app.ts` | `app.ts:830` `async function detectStallPass()`, `:844` `store.read(reader => readAttemptActivity(reader))`, `:927` `safetyForward`, `:845` `detectStalls({… stallAfterMs })`, опция `:354`, дефолт `:570` | `check-anchors.ps1` → OK × 2 + `git grep` |
| Каталог причин: `attempt-stalled` аддитивно в конец | `packages/contracts/src/board.ts:372` член union, `:383` элемент массива `NEEDS_ATTENTION_REASONS` | `check-anchors.ps1` → OK × 2 |
| F1 ревью (кадр «дедуп — это переход») исправлен | `tests/stall-detection.test.mjs:542` — «What this control pins is a property of the *double*, not of the port under…»; `packages/execution/src/stall.ts:54` — новая редакция докблока | прочитано по якорю |
| Хеши R1, закреплённые ревью, для `stall.ts`/`stall-detection` не воспроизводятся **по замыслу** (правка F1 внесена после R1) | `stall.ts` сейчас `F062D5924925B3E8` (закреплён R1 `F1DDDF00718CA8DE`), тест `FB820F14E148C2E2` (R1 `06CC41266DE2FBAD`) | `hashes.ps1` → MOVED × 2, ожидаемо |
| Гейт отчёта 1268/1268, smoke, гейт цитат, `run-counter --self-check` | `runtime-composition-recovery-review.md:29-32` | **не проверено** (не перезапускалось) |

**Остаётся долгом** (названо самим ревью как граница, `:119`, `:169-170`):
- под-проверка F1 «условия `assert` не менялись» **побайтово недоказуема** — копии R1 тест-файла нет ни у кого; ревью заменило её четырьмя косвенными проверками и назвало это границей, а не подтверждением;
- **8 мутаций Lead'а не имеют артефактов прогонов** (ревью §5 п. 4, дельта §7.5 п. 3): сами мутации не переигрывались — вместо них дельта предъявила побайтовую эквивалентность R1→R2 после снятия комментариев.

**Не проверено:** девять тестов `step5-recon-report.md` (`pass 9 / fail 0`), `claim-saga 32/0`, `lease 25/0`, границы `31/0`, `recovery-composition 7/7`, `audit-activity 6/6`.

### 2.6. R-42 (review-automation slice, «и др.»)

| Утверждение | Якорь на `acb9f1d` | Проверка |
|---|---|---|
| Регрессии существуют | `tests/review-staleness.test.mjs`, `tests/review-reject.test.mjs` | `git ls-tree` → обе в коммите |
| Граница владения провенансом — `ReviewQueue`, а не чистый `transitionReview` | `packages/execution/src/review-queue.ts:292` `export type ReviewActor =`, `:414`, `:468`, `:475` | `git grep` → совпадения есть |
| Запись в реестре | `01-MASTER-PLAN.md:541` — R-42 «исправлено: публичный `approveReview` принимает `ReviewActor` и через `admitReviewer`/`refuseAutomatic` возвращает `SECURITY_DENIED`…» | пересказ реестра; **поведение не проверялось** (тесты не перезапускались) |

### 2.7. Хеши: 13 из 20 закреплённых совпали, 7 сдвинулись

`hashes.ps1` (SHA256, 16 hex), сверка блобов `acb9f1d` в **LF-** и **CRLF-форме** против хешей, закреплённых отчётами:

| Вердикт | Файл | На `acb9f1d` | Закреплено | Источник |
|---|---|---|---|---|
| SAME-LF | `packages/controller/src/team-state.ts` | `AF83A26DC14885DE` | `AF83A26DC14885DE` | ревью шага 1 |
| SAME-LF | `tests/instance-migration.test.mjs` | `FC7031ABC4F85E97` | `FC7031ABC4F85E97` | дельта шага 2 |
| SAME-LF | `packages/controller/src/scheduler-arming.ts` | `888F0289FBBD519C` | `888F0289FBBD519C` | дельта шага 3 |
| SAME-LF | `packages/controller/src/scheduler-events.ts` | `14B8E7E707FBB84F` | `14B8E7E707FBB84F` | дельта шага 3 |
| SAME-LF | `scripts/run-counter.mjs` | `9F0071F9C51366A3` | `9F0071F9C51366A3` | дельта шага 4 |
| SAME-LF | `tests/admission-routing.test.mjs` | `CDB6C3EABD58D2D5` | `CDB6C3EABD58D2D5` | дельта шага 4 |
| SAME-LF | `tests/admission-gate.test.mjs` | `695AE2A88293DB70` | `695AE2A88293DB70` | дельта шага 4 |
| SAME-LF | `tests/admission-containment.test.mjs` | `09A8FC681EFE061A` | `09A8FC681EFE061A` | дельта шага 4 |
| SAME-LF | `tests/admission-claim-idempotency.test.mjs` | `F4126208FBCD68D5` | `F4126208FBCD68D5` | дельта шага 4 |
| SAME-LF | `tests/run-counter-defaults.test.mjs` | `124D6D821ABC5503` | `124D6D821ABC5503` | дельта шага 4 |
| SAME-LF | `packages/evidence/src/audit.ts` | `95E9EC45CA938E92` | `95E9EC45CA938E92` | ревью шага 5 |
| SAME-LF | `tests/audit-activity.test.mjs` | `EE3706CD3B1A8075` | `EE3706CD3B1A8075` | ревью шага 5 |
| SAME-CRLF | `packages/controller/src/index.ts` | `D2C39CEBD8C79633` (CRLF) | `D2C39CEBD8C79633` | дельта шага 4 |
| MOVED | `packages/controller/src/scheduler-sources.ts` | `03E9621742FB5DBA` | `A90CF0DE4985B424` | дельта шага 2 — правка N2 |
| MOVED | `tests/scheduler-arming-catalog.test.mjs` | `6B7250E246472679` | `45EA7460E8239CD3` | дельта шага 3 — правка ДF2 (20:10:12) |
| MOVED | `scripts/smoke.mjs` | `E1D134B2D206AFE5` | `E1EB662B610D5525` | дельта шага 3 — правка ДF1 (20:10:07) |
| MOVED | `packages/controller/src/admission-routing.ts` | `20A60EB50D49D09E` | `2B96B30961B76691` | дельта шага 4 — правка Δ-N1 |
| MOVED | `packages/controller/src/app.ts` | `4FF32F0D9F098CE8` | `3DDDFD133E46F5B7` | шаг 5 (врезка W-LIFE) |
| MOVED | `packages/execution/src/stall.ts` | `F062D5924925B3E8` | `F1DDDF00718CA8DE` | ревью шага 5 — правка F1 (R1→R2) |
| MOVED | `tests/stall-detection.test.mjs` | `FB820F14E148C2E2` | `06CC41266DE2FBAD` | ревью шага 5 — правка F1 (R1→R2) |

**Методическая находка этого прохода (важна для будущих сверок).** Проверка «Zакреплённый хеш == хеш на коммите» даёт **ложное „сдвинулось“**, если не учитывать форму перевода строк: `git show` отдаёт блоб в LF, а ревьюеры хешировали рабочее дерево, где часть файлов выложена в CRLF. На `index.ts` (567 строк CRLF) первая редакция моей сверки дала «MOVED», вторая — «SAME-CRLF»: содержимое то же. Проверять надо **обе** формы; для 12 файлов совпала LF-форма, для одного — CRLF. Это же объясняет расхождение `git cat-file -s` (19 238 Б) и размера файла на диске (19 805 Б = 19 238 + 567).

---

## 3. Что сдвинули шаги 3–5 и пост-ревью правки

| Файл | Что сдвинулось | Кто/когда (mtime рабочего дерева) | Чем доказано |
|---|---|---|---|
| `packages/controller/src/scheduler-sources.ts` | докблок `diagnostics()`: «one statement on the lock-free surface» → «a few lock-free statements — the open binding rows, the declared team, and one enumeration of the platform's live sessions» (`:143`) | 2026-10-03 17:59:02, правка N2 дельта-прохода шага 2 | чтение `:138-148`; собственный §4bis отчёта (`:131`) фиксирует именно эту ревизию и её хеш |
| `scripts/smoke.mjs` | **ровно одна** строка: комментарий `:226` «the arming states its transitions on the same channel» → «reports its own outcome on that shared channel» | 2026-10-03 20:10:07 (после дельты шага 3) | `git diff --no-index` против выжившей копии ревьюера `.tmp/step3-review/f1-proof/scripts/smoke.mjs` (её хеш = закреплённый `E1EB662B610D5525`) → **1 insertion / 1 deletion** |
| `tests/scheduler-arming-catalog.test.mjs` | докблок `:78-88` называет артефакт, который надо мутировать (`packages/controller/lib/index.js`), и ссылается на находку ДF2 | 2026-10-03 20:10:12 | чтение `:78-91`; сравнение с R1-копией в том же scratch (`852D753826F08699`) показывает, что помимо этого в файле живёт правка F2 (`:401-403`) |
| `packages/controller/src/admission-routing.ts` | проза о цене отказа разведена по причинам (Δ-N1) | 2026-10-03 23:53:36 (после дельты шага 4, окно 23:31–23:47) | чтение `:621-644`; якорь `stderr.write` `:604` → `:606` |
| `packages/controller/src/app.ts` | врезка шага 5 (детектор застреваний на safety-тике, опция `stallAfterMs`, поверхность `stallDetection`) | 2026-10-04 01:44 / сейчас правится шагом 6 (11:37:37) | `hashes.ps1` (MOVED), `git grep` по якорям шага 5 |
| `packages/execution/src/stall.ts`, `tests/stall-detection.test.mjs` | правка F1 ревью шага 5 (кадр дедупа) | 2026-10-04 02:32:19 / 02:32:48 | `hashes.ps1` (MOVED относительно R1), чтение новых докблоков |
| `packages/contracts/src/board.ts` | `'attempt-stalled'` добавлен в конец union и массива | шаг 5 | `:372`, `:383`; якорь дельты «`:371`» относится к докстроке, а не к члену union |

**Сдвиг анкеров, который стоит держать в голове при чтении ревью шага 4:** в `app.ts` композиция лиза переехала `:585` → **`:669`**, а единственный вызов `arm()` — `:1002` → **`:1349`** (`check-anchors.ps1`, MISS-контроли: на `:585` теперь `let controller: MyWorkStore | undefined`, на `:1002` — `planStore ??= createPlanStore(controller)`). Диагностическая запись рядом с путём отправки работы тоже переехала: `:687-691` в ревизии шага 4 больше не «stderr», а докблок о живых сессиях; ближайшая запись — `app.ts:957`. **Порядок** «строка пишется до `admit`» я при этом не перепроверял.

---

## 4. Открытые находки ревью, которые остаются долгом отчётов

| № | Уровень | Где | Состояние на `acb9f1d` | Чем закрывается |
|---|---|---|---|---|
| ДF1 (шаг 3) | MINOR | `runtime-composition-arming-slice.md:159,160,225` | **открыто**: 3 цитаты снятого текста отказа; в `:328` тот же отчёт цитирует правильный | заменить цитату на «the arming states its own outcome exactly once» |
| ДF2 (шаг 3) | MINOR | тест `:78-88` | **закрыто** (вариант «а»: артефакт назван) | — |
| Δ-N1 (шаг 4) | NIT | `admission-routing.ts:621-637` | **закрыто**: проза разведена по причинам | — |
| N1 (шаг 2) | MINOR | `runtime-composition-instances-slice.md:258` | **закрыто** в артефакте: §4bis/§5/§6 обновлены, хеши совпали с моим замером | — |
| N2 (шаг 2) | NIT | `scheduler-sources.ts:143` | **закрыто** («a few lock-free statements») | — |
| M3 (шаг 1) | MINOR, уровень владельца | `team-state-schema.ts:108` (`ledgers TEXT NOT NULL`) | **открыто как решение**: производителя §30-измерения нет; связано с **R-55** | решение владельца: переезд домена в пакет-владелец либо «строка не отдаётся вовсе» |
| M4 (шаг 1) | MINOR, проектная граница | `team-state.ts` (отказ источника «всё-или-ничего») | **открыто как решение**: карантина строк нет, лечится SQL-правкой руками | строка о цене в R-55/эвиденс (предложение ревьюера) |
| N1–N3, N5, N6 (шаг 1) | NIT | `scheduler-sources.ts:58,93`; `tests/team-state.test.mjs:294,302,497`; `tests/storage/read-surface.test.mjs:52`; `r26-decomposition.md:141` | **оставлены Lead'ом как есть** (`slice-review:297`) | стилистика/решение владельца |
| Под-проверка F1 (шаг 5) | граница | ревью `:119`, `:169` | **остаётся границей**: байтового «до/после» условий `assert` нет и быть не может | только сохранение копий ревизий впредь |
| Мутации Lead'а (шаг 5) | граница | ревью §5 п. 4 | **остаётся**: 8 мутаций без артефактов прогонов | прогонные логи мутаций в следующий раз |
| Открытые остатки гейта 2026-09-28 | — | `stage4-landing-gate.md:40` | **частично воспроизведено**: `AttemptGatePort.run` действительно без `signal` — `packages/contracts/src/verification.ts:262` `run(request: AttemptGateRequest, meta: OperationMeta)`, `git grep -c signal` по файлу → **exit 1** (0 совпадений) | отдельный слайс; остальное из списка не перепроверялось |
| Флак `101/102` (2026-09-28) | — | `stage4-landing-gate.md:51` | **не проверено** (кандидаты названы самим гейтом) | — |

---

## 5. Стоящий долг: D19 / R-10 / R-12

### 5.1. D19 — «Судьба MW-001…MW-020 и правило приёмки (P9)»

- **Где записано:** `10-DECISIONS.md:1647-1760` (решение целиком), сводка — `:82` (таблица §0.4) и `:1870`; носители правила — `30-CARD-EDITS.md` и `.work/README.md` (`:1756`), триггеры пересмотра — `:1752`.
- **Кто владелец:** **[ВЛАДЕЛЕЦ]** (правило), **[АГЕНТ]** (что следует из чисел) — `:1649`. Действия на доске (перевод MW-001 в `done` с обоснованием) — действие владельца (`:1746`, `:1756`).
- **Что решено:** вариант **B** сегодня, вариант **C** — целевое состояние после этапа 4 (`:1739`). Правило B: `done` требует (1) хотя бы одного `succeeded`-исполнения, (2) отсутствия `failed` с **содержательным** вердиктом, (3) для каждого «инфраструктурного» `failed` — строки-обоснования с дословной причиной (`:1750`). Источник истины по статусам — Host-леджер `ledger-v2.json`, а `tasks.json` и `board-export.json` статусами не являются (`:1751`).
- **Что осталось (на `acb9f1d`):**
  1. Правило **не введено в действие**: в `.work/README.md` нет ни строки-обоснования, ни поля `failedRunAccepted` — `git grep -n failedRunAccepted acb9f1d -- .work/README.md` → **exit 1** (0 совпадений).
  2. `MW-001` в живом леджере по-прежнему `failed` — **не проверено мной** (живой леджер вне мандата); сам D19 говорит, что решение по ней — правка статуса владельцем.
  3. Триггер №1 (`attemptId` в леджере после этапа 4) **не сработал в корпусе**: ни один артефакт кампании не фиксирует появление `attemptId` в Host-леджере; конвейер попытки живёт в `packages/**` и к леджеру доски не подключён.
  4. `MW-016` (перезапуск) и `MW-002` (24 нерезолвимых строки пресета `standard`) — отдельные действия владельца (`:1747`, `:1756`), в корпусе не закрыты.

### 5.2. R-10 — «Правило D19 неисполнимо»

- **Где записано:** `01-MASTER-PLAN.md:499` (§16): «поля для обоснования `failed`-исполнения в схеме `tasks.json` нет (12 ключей), списка падений нет, MW-071 ссылается на несуществующий §5.4». **Кто:** `card-ledger`. **Статус в реестре:** «отправлено».
- **Что проверил на `acb9f1d`:**
  1. **Носителя правила в `tasks.json` нет.** `node .tmp/w-doc/inspect-tasks.mjs` → exit 0: 55 записей, объединение ключей записи — **13** (`acceptance, adrs, baselineItems, dependsOn, id, phase, report, scope, sections, status, supersededBy, supersededReason, title`); единственный «причинный» ключ — `supersededReason`, и он про замену карточки, а не про падение исполнения. То есть «12 ключей» R-10 устарело числом, но **существо дефекта держится**: поля под строку-обоснование нет.
  2. **Карточки MW-071 нет ни файлом, ни записью.** В `.work/tasks/` — `MW-001…MW-055`; в `tasks.json` — те же 55 (`ids >= MW-056: (none)`; min 1, max 55). В `30-CARD-EDITS.md` MW-071 определена (`:1008-1019`) и записана в сводный блок (`:1152`), но **не создана**.
  3. **Списка падений R-10 больше не соответствует дереву**: он существует как `evidence/lead-15-legacy-board.md` (7 `done`-карточек с падениями — MW-003…MW-008 и MW-043; осиротевший воркспейс `3fc33afb` — `:12`, `:15-18`); корпус сам это признаёт (`92-RED-TEAM-B.md:508` — «Правило `done` **исполкомо уже сегодня**: список `evidence/lead-15-legacy-board.md` существует»). То есть из трёх пунктов R-10 первый и третий — про носителя и ссылку — **описаны** в `30-CARD-EDITS.md` (`:1284`, `:1290`, `:1316` — поле `failedRunAccepted` и его формат; `:1406` — разбор R-10: «`§5.4` → §4.4», «9» → `N` из списка Lead'а), а **второй** (нет списка падений) снят самим деревом.
  4. **Артефакта инвентаризации нет**: поиск `reconciliation*` по `.work/**` → пусто, хотя приёмка MW-071 требует отчёт `reconciliation-<дата>.md` (`30-CARD-EDITS.md:1014`).
- **Что осталось:** поле `failedRunAccepted` нужно завести в схеме леджера (и/или в `.work/README.md` дословно) и выполнить инвентаризацию — то есть **создать и исполнить MW-071**. Владелец — `card-ledger`; в README кампании этот долг не числится (`README.md:68` называет остаточным только R-55), поэтому расхождение «реестр говорит `отправлено`, сводка говорит „один долг“» — сам по себе предмет для решения владельца.

### 5.3. R-12 — «Граф карточек»

- **Где записано:** `01-MASTER-PLAN.md:501`: 10 из 18 новых карточек — sinks; 8 рёбер объявлены в шагах, но отсутствуют в `tasks.json`; инверсия `MW-070 ↔ MW-013/MW-022`; `MW-029`/`MW-047` противоречат друг другу; 11 пар «два ID на одно действие»; §3.21 заявляет 19 записей при 18 фактических. **Кто:** `card-ledger`. **Статус:** «отправлено».
- **Что проверил на `acb9f1d`:**
  1. **Со стороны плана граф чист по собственному чекеру.** `pwsh -File .tmp/plan-v03-cards/verify-final.ps1` → **exit 0**: `nodes = 75`, `new cards = 20 (55 base + 20 new)`, `cycles = 0`, `sinks among new cards = 0`, `problems = 1` — и единственная проблема объявлена ожидаемой (`MW-035 → MW-027`, обе superseded); ids новых: 56…74, 76.
  2. **Числовая база R-12 сдвинулась:** новых карточек теперь **20**, а не 18 (`30-CARD-EDITS.md:5`, `:1395`), и «10 из 18 sinks» на текущем графе **не воспроизводится** — чекер печатает `sinks among new cards = 0`.
  3. **Ремонт R-11 подтверждён структурно:** `check-deps.ps1` больше не второй чекер, а делегат: `& (Join-Path $PSScriptRoot 'verify-final.ps1')` (прочитано), то есть «73 против 74 узлов» — расхождение снято.
  4. **Со стороны леджера ничего не изменилось:** `tasks.json` — те же 55 записей и **159** рёбер (`dependsOn`), записей `MW-056+` — **0**. Значит класс «объявлено в шагах, отсутствует в `tasks.json`» на `acb9f1d` **держится целиком**: ни одной новой карточки и ни одного ребра к ним в леджере нет.
  5. **Не проверено:** «инверсия `MW-070 ↔ MW-013/MW-022`», «`MW-029`/`MW-047` противоречат друг другу», «11 пар два ID на одно действие», «§3.21 заявляет 19 записей при 18 фактических» — эти под-пункты я не перепроверял.
- **Что осталось:** перенести 20 определений и их рёбра в `tasks.json` (и закрыть оставшиеся под-пункты) — владелец `card-ledger`.

### 5.4. Чего в этом разделе не хватает

Долг **R-55** (durable-схема Team/Workspace/Agent — временный дом в `controller` с планом переезда и триггером, `01-MASTER-PLAN.md:559`) и **R-59** (гонка повторного `start()`, `:565`, «открыто, вне объёма шага 3») в задание не входили, но именно они названы открытыми в сводке кампании (`plan-v0.3/README.md:68`, `:70`). R-59 **актуален для шага 6**: его триггер пересмотра — «появление любого второго вызывающего `start()` (встроенный/резидентный режим, внешний супервизор)»; шаг 6 вводит продакшн-композицию попытки, поэтому триггер стоит перечитать перед приёмкой шага.

---

## 6. Дрейф дерева во время прохода

| Момент | `git status --short` | Что это значит |
|---|---|---|
| 11:32 (старт) | `?? .work/plan-v0.3/evidence/runtime-composition-worker.md` | чистый чекпойнт + незакоммиченный дизайн шага 6 |
| 11:38 (середина) | ` M packages/controller/src/app.ts` (72 272 Б, 11:37:37), `?? packages/controller/src/attempt-launch.ts` (18 501 Б, 11:37:15) | шаг 6 (слот `L-WIRE`, `task-1`) уже пишет в дерево: `app.ts` вырос на +193/−2 строки относительно коммита |
| 11:45 (конец сверки) | ` M app.ts`, ` M packages/gate-runner/src/index.ts`; новые: `attempt-launch.ts`, `attempt-run.ts`, `attempt-context.ts`, `gate-runner/src/artifact-sink.ts`, `tests/{attempt-run-port,attempt-context-port,gates-worker-composition,worker-production}.test.mjs`, `tests/lib/attempt-fakes.mjs` | слоты `W-RUN`, `W-CTX`, `W-GATE`, `W-E2E` развернулись: дрейф продолжился, но ни один файл, который я проверял на коммите, не был затронут моими действиями |

Следствия для этого документа: все якоря и хеши — **на коммите**; «`:1349` вызов `arm()`» и прочие номера строк относятся к `acb9f1d` и на живом дереве уже могут не совпадать. Шаг 6 (`runtime-composition-worker.md`, дизайн-проход, 5 read-only скаутов, слоты — `§3`) в объём этой сверки не входит: его артефакт не закоммичен, приёмки у него нет.

---

## 7. Сводка: что можно утверждать на `acb9f1d`

1. **Отчёты шагов 1–5 стоят `READY_FOR_REVIEW`; приёмки нет ни у одного.** Ревью пройдены: шаг 1 — `PASS WITH FINDINGS`, шаг 2 — `PASS WITH FINDINGS` + `FIXES VERIFIED`, шаг 3 — `PASS WITH FINDINGS` + `FIXES VERIFIED`, шаг 4 — `PASS WITH FINDINGS` + `FIXES VERIFIED`, шаг 5 — `PASS WITH FINDINGS` + `FIXES PARTIALLY VERIFIED` → R3 `FIXES VERIFIED`.
2. **13 из 20 закреплённых хешей совпадают с коммитом байт в байт** (12 в LF-форме, 1 в CRLF); 7 сдвинулись, и **все 7 объяснены**: 5 — пост-ревью правки (N2, ДF1/ДF2, Δ-N1) и врезка шага 5, 2 — R1-хеши `stall`-файлов, сдвинутые правкой F1 по замыслу.
3. **Пять ревью-находок закрыты в артефактах** (N1, N2 шага 2; ДF2 шага 3; Δ-N1 шага 4; R3 шага 5) — проверено по исходнику/тексту, а не по заявлениям.
4. **Два вопроса остаются открытыми долгами отчётов:** ДF1 (цитаты в отчёте шага 3) и M3/M4 ревью шага 1 (уровень владельца).
5. **Стоящий долг кампании:** D19 не введён в действие (нет носителя в `.work/README.md` и в схеме леджера), R-10 держится в исполнимой половине (MW-071 не создана: ни файла, ни записи, ни отчёта инвентаризации), R-12 держится на стороне леджера (0 из 20 новых карточек в `tasks.json`, 0 рёбер к ним), при том что граф плана по собственному чекеру чист (75 узлов, 0 циклов, 0 sinks). Владелец R-10 и R-12 — `card-ledger`; владелец D19 — владелец доски.
6. **Что не даёт сказать «этап 4 закрыт»:** композиция шага 6 в работе; R-59 (второй вызывающий `start()`) — прямой триггер шага 6; R-55 (владение durable-домена) не переехало.

---

## 8. Приложение: команды, exit-коды, наблюдения

| Команда | Exit | Наблюдение |
|---|---|---|
| `git rev-parse HEAD` | 0 | `acb9f1da543d1dfb0a828849b8d27c4a413dee2c` |
| `pwsh -NoProfile -File .tmp\w-doc\check-anchors.ps1` | **0** | `TOTAL=48 HAS=28 MISS_CONTROLS=4 SHOW=16 FAILURES=0` — 28 якорей «строка содержит ожидаемое» на блобах коммита, 4 MISS-контроля намеренно (анкеры, которые шаги 3–5 сдвинули), 16 строк напечатаны для чтения |
| `pwsh -NoProfile -File .tmp\w-doc\hashes.ps1` | **0** | `SAME_LF=12 SAME_CRLF=1 MOVED=7 TOTAL=20` (таблица §2.7) |
| `pwsh -NoProfile -File .tmp\w-doc\evidence-run.ps1` | **0** | 15 строк `команда → exit → наблюдение`; ключевые: `failedRunAccepted` в `.work/README.md` → **1**; `failedRunAccepted` в `30-CARD-EDITS.md` → **0**; `record(admission, plan, decision)` → **0**; `process.stderr.write` → **0**; `the arming states its transitions` в отчёте шага 3 → **0**; в `smoke.mjs` → **1**; `exactly once` в `smoke.mjs` → **0**; `is a runtime handle` в `tests/team-state.test.mjs` → **0**; `attempt-stalled` в `board.ts` → **0**; `MAX(occurred_at)` в `audit.ts` → **0**; `packages/controller/lib/index.js` в тесте шага 3 → **0**; `DAILY_RUN_CEILING` в `scripts/**` → **1**; `git ls-tree ... packages/controller/lib` → **0** и **пустой вывод** |
| `node .tmp\w-doc\inspect-tasks.mjs` | **0** | 55 задач; ключей в объединении — 13; `MW-071` не найден; 159 рёбер `dependsOn`; `ids >= MW-056` — нет |
| `pwsh -NoProfile -File .tmp\plan-v03-cards\verify-final.ps1` | **0** | `nodes = 75`, `new cards = 20`, `cycles = 0`, `sinks among new cards = 0`, `problems = 1` (ожидаемое ребро `MW-035 → MW-027`) |
| `git diff --no-index .tmp/step3-review/f1-proof/scripts/smoke.mjs scripts/smoke.mjs` | 1 (файлы различаются) | `1 file changed, 1 insertion(+), 1 deletion(-)` — ровно комментарий `:226` |
| `git show acb9f1d:packages/controller/src/admission-routing.ts > .tmp\w-doc\probe-ar.ts` + `Get-FileHash` с двух сторон | 0 | блоб и файл рабочего дерева совпали по SHA256 и длине (28 212 Б) — извлечение блобов байтово точно |

**Что в этом приложении отсутствует намеренно:** прогоны тестов, `typecheck`, `build`, гейт цитат, `smoke`, `run-counter --self-check`, любые хеши бандлов. Причины — §0.3.

---

*Слот W-DOC (`task-6`), 2026-10-04, `Asia/Yekaterinburg`. Приёмка принадлежит владельцу: этот документ фиксирует состояние и доказательства, а не вердикт.*
