# Независимое ревью шага 8 «Честные правки конвейера + сквозной гейт этапа 4»

- **Режим:** review (независимый ревьюер, не автор ни одной из проверяемых правок; read-only по дереву, мутации — только по правилу §3.1 с побайтовым возвратом).
- **База:** `main` `cd4013b11c37addfdf19746424f5bdbc9df06dab`; `git status --porcelain` на входе: 24 отслеживаемых + 9 новых (все — объявленный write-scope шага 8).
- **Вход:** `.tmp/runtime-composition/FREEZE-gate.md` (D1–D10 + дельты 1а–1е, 2а–2д, 3а–3в), `.work/plan-v0.3/evidence/runtime-composition-gate.md`, отчёт исполнения `.work/plan-v0.3/evidence/runtime-composition-gate-slice.md` (появился в 00:03), `.tmp/runtime-composition/gate.log`.
- **Скратч:** `.tmp/runtime-composition/review/` (планы мутаций, резервные копии, хеши, логи прогонов).
- **Дерево двигалось во время ревью:** Lead правил только документы (`01-MASTER-PLAN.md` 00:02, `README.md` 00:03, `.work/plan-v0.3/README.md`). Все пять файлов, которые я мутировал, на конец ревью **байт-идентичны** базовому снимку (SHA256), а `packages/**` вне write-scope шага не тронут.

---

## 1. Вердикт

**PASS WITH FINDINGS** — все семь приёмок подтверждены по источникам (четыре несущих — ещё и пятью мутациями с доказанным побайтовым возвратом), контракты шагов 3–7 и границы держатся, числа отчёта воспроизводятся; открыто два MINOR и три NIT, ни один не отменяет приёмку и не требует второго прогона шага.

---

## 2. Проверенные команды

| Команда | exit | Наблюдение |
|---|---|---|
| `git rev-parse HEAD` | 0 | `cd4013b11c37addfdf19746424f5bdbc9df06dab` — база FREEZE совпадает |
| `git status --porcelain` (23:48) | 0 | 24 `M` + 9 `??`; `packages/core/**`, `packages/execution/src/review-queue.ts`, `packages/controller/src/admission-routing.ts`, `pnpm-lock.yaml` отсутствуют |
| `git status --porcelain` (00:2x) | 0 | 27 `M` + 11 `??`: добавились только `.md` (README, plan README, master plan, отчёты); `packages/**` — те же 15 файлов |
| `git status --porcelain -- <граница>` (9 путей) | 0 | `core`, `review-queue.ts`, `admission-routing.ts`, `pnpm-lock.yaml`, `execution/src/schema.ts`, `worktree-adapter`, `tests/lib`, `scripts/smoke.mjs`, `tests/scheduler-events.test.mjs` — `untouched` у каждого |
| чтение `gate.log` | 0 | `EXIT[typecheck]=0` (15 проектов), `EXIT[build]=0`, `EXIT[smoke]=0` («all steps passed»), `EXIT[check:plan]=0`, `EXIT[check:ledgers]=0`, `EXIT[test]=0`; **tests 1427 / pass 1427 / fail 0 / skipped 0 / cancelled 0**, `duration_ms 631182` |
| `node scripts/check-plan-citations.mjs` (повторно, 00:2x) | 0 | `PASS (scope=full)`, 59 advisory — тот же набор, что в гейте; покрывает документы, правленные после гейта |
| `node scripts/ledger-sync.mjs --strict --scope repository-only` (повторно, 00:2x) | 0 | `PASS`, `cards compared: 56`, 0 расхождений, `INDEX.md` воспроизводится из `tasks.json` |
| `node -e` чтение шапок DSH-источников | 0 | все цитаты платформы точны: `runtime-types.ts:109` (`AgentStatus='idle'\|'running'`) и `:172` (`readonly status: AgentStatus` — обязательное поле), `list.ts:114` (`running: agents.get(id)?.status === 'running'`) и `:146-153` (`summarizeCold` → `agentAvailable:false, running:false`), `commands.ts:330` (`hasPromptRequest` → `{accepted:true}`), `:364-365` (`steer` vs `followup` без проверки хода), `:477-478` (гвард `session/steer-unavailable` принадлежит `updateQueue`), `:602-613` (идемпотентность по `rpcId === requestId`) |
| `Get-FileHash` 5 файлов до/после мутаций | 0 | **ALL 5 FILES BYTE-IDENTICAL TO BASELINE** (`adapter.ts 57c008f1…`, `worker.ts 5fe5cdaa…`, `review-launch.ts 49a7099c…`, `dsh-session.ts c49ec01a…`, `app.ts ef9160cb…`) |
| `node .tmp/…/mutate.mjs m1…m5` | 0 | пять мутаций, наблюдения — §3.1; каждая откачена с совпадением SHA256 и зелёным повторным прогоном |
| `Get-Item $env:USERPROFILE\.dsh\task-board\ledger-v2.json` | 0 | 369 794 Б, mtime 2026-10-04 10:01:34 — совпадает с замером W-DOC; за время шага леджер доски не писался |
| статический подсчёт `^test\(` по 11 файлам | 0 | `attempt-binding 7`, `attempt-head-pin 7`, `review-evidence-witness 6`, `attempt-context-port 17`, `runtime-delivery 6`, `ledger-sync 7`, `stage4-gate 6`, `integration-production 11`, `review-production 17`, `beads-adapter 74`, `boundaries 32` — **все числа отчёта §2 совпали до единицы** |

---

## 3. Findings

### F1 — MINOR. Обязанность монтажа `workspaceConfig` (FREEZE §3.8, §4.2) не исполнена в композиции

- **Где:** `packages/controller/src/app.ts:485` (`attemptContext?: AttemptContextPort`), `:1910` (`const seamContext = options.attemptContext`), `packages/controller/src/attempt-context.ts:112`.
- **Что не так:** FREEZE §3.8 объявляет аддитивную опцию композиции «`workspaceConfig` (проброс в контекст-порт)», §4 п.2 — «`workspaceConfig` → `AttemptContextPort`». В `MyWorkApplicationOptions` такой опции нет и `app.ts` нигде резолв не передаёт: порт инжектируется целиком (`options.attemptContext`), поэтому композиция физически не может вложить в него опцию. Резолв передаёт **развёртывание** — в сквозном гейте `tests/stage4-gate.test.mjs:859-861` (реальный `core.resolveWorkspaceConfig`). Приёмка №5 выполнена: источник назван в докблоке порта, `tests/attempt-context-port.test.mjs` доказывает **происхождение** числа (две разные ревизии слоя → два разных значения; замороженный `workflow`-контр-пример — decoy).
- **Почему важно:** расхождение контракта и кода, а не поведения; развёртывание, собравшее порт без `workspaceConfig`, получит прежний `missing:['workflow']`, и композиция об этом не предупредит. Отчёт **уже называет** это (slice §4: «резолв передаёт развёртывание, композиция доносит готовый порт»), поэтому для приёмки шага пункт закрыт; остаётся расхождение с буквой FREEZE.
- **Минимальная правка:** правка текста FREEZE §3.8/§4.2 (монтаж принадлежит развёртыванию — порт инжектируется готовым) либо, если нужна опция композиции, строить порт в `app.ts` при отсутствии `attemptContext`.

### F2 — MINOR. У обёртки `bindingGraph` нет ни одного теста, отличающего её от сырого прокси

- **Где:** `packages/controller/src/app.ts:1101-1120` (обёртка), `:1888` (`graph: bindingGraph`), `packages/execution/src/service.ts:535-556` (сага сохраняет только код), `tests/integration-production.test.mjs:1095-1134` (негативный контроль).
- **Что не так:** и обёртка, и сырой форвардящий `Proxy` (`app.ts:1075-1079`) отказывают типизированным `ADAPTER_UNAVAILABLE`, а сага записывает только код, не `details.reason` — значит durable-detail `binding: failed:ADAPTER_UNAVAILABLE` **одинаков** для обеих реализаций. Мутация m5 (§3.1): `graph: bindingGraph` → `graph: graph` — `integration-production` остаётся **зелёным** (11/11). Ту же неразличимость фиксирует и таблица мутаций отчёта (slice §3, строка W-BIND: «`integration-production` остаётся зелёным»).
- **Почему важно:** дельта 2б заморозила именно «явный типизированный отказ с `details.reason='binding-unsupported'`, **а не** бросание из прокси». Код свойство реализует (проверено чтением: обёртка спрашивает **разрешённый адаптер**, а не прокси), но свойство не защищено регрессией: удаление обёртки пройдёт все 1427 тестов.
- **Минимальная правка:** один тест, наблюдающий причину напрямую (вызов `bindAttempt` на графе-адаптере без операции → `MyWorkError` с `details.reason === 'binding-unsupported'`), либо запись `reason` в durable-detail саги рядом с кодом.

### F3 — NIT. Приоритет `planRevision` над явным `--board` не покрыт тестом

- **Где:** `scripts/ledger-index.mjs:135-150`, `tests/ledger-sync.test.mjs:240-248`.
- **Что не так:** докблок объявляет порядок `--revision` → `planRevision` → явный `--board`; тест проверяет `planRevision` без `boardPath` и `{}`, но не случай, когда заданы **оба**.
- **Почему важно:** это и есть предмет правки (штамп `325 → 2`, машино-локальный счётчик убран из отслеживаемого файла); регрессия, вернувшая доску вперёд плана, останется незамеченной.
- **Минимальная правка:** `assert.equal(resolveRevision({ planRevision: 7, boardPath: <существующий файл> }), 7)`.

### F4 — NIT. Формулировка «в транзакции завершения попытки» сильнее кода

- **Где:** `packages/execution/src/worker.ts:639-642`, `packages/execution/src/worktree-store.ts:150-163`, `01-MASTER-PLAN.md:594` (R-80).
- **Что не так:** `saga.settle` пишет своё в своих транзакциях (`service.ts:1162`), запись головы — **отдельный** `store.transaction` уже после терминального состояния попытки; сеттлмент и голова — две транзакции. Докблок `worktree-store.ts` («hands that same SHA here in the transaction of the attempt's completion») и FREEZE §3.4 читаются как одна транзакция.
- **Почему важно:** окно «попытка терминальна, голова не записана» реально, и Lead **уже зарегистрировал его как R-80** с причиной (store не принимает async-тело). Дефект закрыт записью; неточна только формулировка в докблоке.
- **Минимальная правка:** привести фразу докблока к «in a transaction immediately after the attempt settles», сославшись на R-80.

### F5 — NIT. Две расхождения текста отчёта с текущим деревом (дерево двигалось после записи)

- **Где:** `runtime-composition-gate-slice.md` §5.10 (строка 83) и §2 (строка 36).
- **Что не так:** (а) §5.10 говорит, что правило `done` «в корневом `README.md` есть в другой редакции — **без** клаузулы об обосновании»; на момент ревью корневой `README.md` (правка 00:03) уже содержит «**Клаузула обоснования (уточнена 2026-10-05, шаг 8)**» с полем `failedRunAccepted`. Требование карточки (`.work/README.md`) при этом действительно не выполнено — там слова `failedRunAccepted` нет, и это названо честно. (б) «25 отслеживаемых файлов изменено, 9 новых» — на конец ревью 27/11 (добавились `README.md`, `.work/plan-v0.3/README.md`, отчёт ревьюера).
- **Почему важно:** отчёт читают как снимок; расхождение в скобках — мелочь, но именно такие строки потом цитируют как факт.
- **Минимальная правка:** снять/поправить скобку в §5.10 и заменить «25/9» на «на момент гейта 24/9, на конец шага 27/11 (только `.md`)».

### 3.1 Мутации (пять, каждая не инертна, каждая откачена)

Протокол: файл → копия в `.tmp/runtime-composition/review/<id>.orig` → SHA256 до → правка одной точной литеральной заменой (проверка единственности вхождения) → сборка пакета под локом (`node ../../scripts/with-build-lock.mjs <pkg> node ../../node_modules/tsdown/dist/run.mjs`) → `node --test --test-isolation=none "tests/<файл>"` → возврат из копии → SHA256 после → пересборка → повторный прогон (обязан быть зелёным).

| id | Ломка (файл:строка) | Наблюдение под мутацией | Возврат |
|---|---|---|---|
| m1 | `beads-adapter/src/adapter.ts:350` — чтение привязки без `requiresActiveAttempt` | **FAIL**: `✖ the attempt binding round-trips through real metadata and survives a state move (real bd)`; `tests 74 / pass 73 / fail 1` | SHA256 совпал (`57c008f1…`); пересборка 0; повтор `74/74 pass 0 fail` |
| m2 | `execution/src/worker.ts:878-879` — пин гейтов = `worktree.headSha` вместо прочитанной головы | **FAIL**: 3 из 7 красных, включая `✖ a committed head is the pin of the gates…`, `✖ a head that really moves while the gates run is still refused`, `✖ the head is written when the attempt settles…` | SHA256 совпал (`5fe5cdaa…`); пересборка 0; повтор `7/7` |
| m3 | `controller/src/review-launch.ts:1543` — «нет ссылок» перестаёт быть отказом | **FAIL**: 2 из 6, включая `✖ a settle that names no references queues nothing, and the refusal is typed` и `✖ the references are not durable: a restart re-supplies them…` | SHA256 совпал (`49a7099c…`); пересборка 0; повтор `6/6` |
| m4 | `controller/src/dsh-session.ts:803` — `running` → `queue` | **FAIL**: ровно 3 из 6 — **(а), (б), (г)**; совпало с таблицей мутаций отчёта (slice §3, W-DELIVERY: «вернуть жёсткий `'queue'` → 3 красных ((а),(б),(г))») | SHA256 совпал (`c49ec01a…`); пересборка 0; повтор `6/6` |
| m5 | `controller/src/app.ts:1888` — сага получает сырой `graph` вместо `bindingGraph` | **PASS** (11/11) — то есть тест **не** отличает обёртку; это находка F2, а не инертная мутация | SHA256 совпал (`ef9160cb…`); пересборка 0; повтор `11/11` |

Дополнительно: первая попытка m2 отказала на `OCCURRENCES=0` (в `worker.ts` окончания строк CRLF) — раннер отказал **до** правки, дерево осталось целым; после правки якоря мутация прошла.

---

## 4. Что проверено и сочтено корректным

**Приёмка №1 (`R-76`) — подтверждена.** `TaskGraphPort.bindAttempt?` аддитивна, `transition`/`TASK_GRAPH_CAPABILITIES`/`PORT_CONTRACTS` не двигались (баррель править не понадобилось: `export *`), `core/src/task.ts` не тронут (`git status`), `expectedRevision?` есть (дельта 2г). Сага вызывает операцию **всегда** (никакой `typeof`-пробы: `bind.call`; отсутствие метода даёт `TypeError`, пойманный рядом) и пишет исход durable-detail'ом **существующего** шага `projection` — `STEP_ORDER` не двигался, в обеих точках (основная и recovery; recovery переустанавливает привязку именно потому, что окно «состояние перешло, привязка нет» и есть причина ветки). Ревизия, уходящая в порт, — та, что вернул переход (тест пина: `expectedRevision: 2` против `intent.baseRevision = 1`). Beads: `toTask` отдаёт привязку **только** для состояний, требующих попытки (C1 закрыт по существу, а не замаскирован — m1), `bindAttempt` требует `requiresActiveAttempt(current.state)`, сверяет `expectedRevision` и пишет под `--if-status` с `BD_EXIT_GUARD_FAILED` → `STALE_REVISION` (та же идиома, что у `transition`), ключ `mw.active_attempt` назван в ADR-035 и в тесте третьим местом. Негативный контроль «порт без операции» даёт durable `binding: failed:ADAPTER_UNAVAILABLE`, сага не откатывается, следующий переход падает типизированным `TASK_CONFLICT`. Фикстура `integration-production` перестала синтезировать привязку (`transition` её не выдумывает), `stage4-gate` идёт по графу, который её не пишет.

**Приёмка №2 (`R-73`) — подтверждена.** `WorkerDeps.readHead?` структурен (нового импорта в `execution` нет), голова читается **после** ответа сессии и **до** `gates.run`, валидируется по 40-hex и отказывается типизированно до гейтов; **тот же** SHA идёт в пин (`collectGateVerdicts` request) и в `attempt_worktree.head_sha` через `settleAttemptWorktree` при завершении (m2: подмена пина красит 3 из 7). Без reader'а поведение прежнее (`registration.headSha ?? baseSha`, durable-головы нет). Попытка без коммита зелёная; реально уехавшая голова по-прежнему `GATE_HEAD_MOVED`; второй сеттлмент ничего не меняет; `approveReview`/`review-queue.ts` не тронуты, а сквозной сценарий показывает, что claim и approval говорят о той же голове (m2 не трогал запись головы — и тест «head is written when the attempt settles» покраснел, что подтверждает связность обоих утверждений).

**Приёмка №3 (`R-74`) — подтверждена.** `AttemptLaunchRecord.artifactRefs` = `report.artifactRefs` вербатим (без фильтрации), `ReviewSettleRequest.artifactRefs?` → `ReviewEvidenceRequest.artifactRefs` (обязательное у шва), композиция передаёт их из записи запуска или **не передаёт поле вовсе**; «нет ссылок» (нет поля, пусто, не список) — типизированный `CONTRACT_MISMATCH` **до** разрешения шва, до walk и до очереди (m3: снятие гейта красит 2 из 6). `readArtifactRef` не тронут; `kind='diff'` по-прежнему без писателя — названо (R-79).

**Приёмка №4 (`R-77`) — подтверждена.** Три глагола аддитивны, делегируют, при отсутствии подсистемы возвращают `Result` с `ADAPTER_UNAVAILABLE`/`details.reason='surface-not-composed'` (+`surface`/`seam`/`missing`) — форма делегата, названная в дельте 1г; снимки шага 7 не изменены, из барреля ничего не удалено (`DSH_TURN_STATE_UNKNOWN` добавлен). Сквозной сценарий вызывает **приложение**, а голое развёртывание отказывает всеми тремя глаголами.

**Приёмка №5 (`R-70`) — подтверждена** (с оговоркой F1). Источник назван в докблоке порта дословно — ревизия **применённого слоя конфигурации** `'workflow'`, не движка; значение берётся из `layerRevisions['workflow']`, ноль не минтится, отсутствие даёт прежний `missing:['workflow']`. Тесты доказывают происхождение (реальный резолвер, две ревизии слоя → два значения, замороженный `workflow`-счётчик — decoy, резолюция без слоя → отказ), а сквозной гейт строит попытку на реальном резолве.

**Приёмка №6 (`E-52`) — подтверждена.** `DshAgent.status?` объявлен и читается с **живого агента**, не из ростера (тест (а) пинит `agents.get` и отсутствие `session.list`); `running→steer`, `idle→queue`, нет агента → `queue` (консервативный выбор назван), значение вне union/отсутствие поля → отказ **до** доставки с `details.reason='TURN_STATE_UNKNOWN'`, `stage='before-delivery'`; гонка `session/steer-unavailable` — типизированный отказ `at-delivery`, без переигрывания в `queue`; `requestId = dsh-mywork-${runId}` стабилен, `mintRequestId` остался переопределением; `AgentRuntimePort`/`packages/contracts/src/attempt-run.ts` не тронуты (5 операций). Дельты 1б/3а исполнены как заморожено: пин `tests/runtime.test.mjs` остался `[['queue','do the work']]` (сдвинулся только номер строки — 427→445), а нереалистичные фикстуры починены, а не подпёрты ослаблением D8.

**Приёмка №7 (сквозной гейт) — подтверждена.** `tests/stage4-gate.test.mjs` — реальная композиция, фейковые сессии, тумблер `attemptRuntime='off'`. Плечи: журнал `ready->assigned->executing->awaiting-review->reviewing->approved->integrating->done`; привязка пишется проекцией сразу после перехода (`applied() = ['transition:ready->assigned','bindAttempt:attempt-…']`, detail `binding: applied`); коммит сессии → пин = прочитанная голова, у вердиктов нет блока `head-moved`, `attempt_worktree.head_sha` заполнен; свидетель получает ровно ссылки прогона (`context-snapshot`,`gate-result`×2,`worker-report`), равные `launch.artifactRefs`; `revisions.workflow` = реальная ревизия слоя; вердикт и интеграция — через приложение. **Reject упражняется честно**: `reviewing→changes-requested`, `review.rejected`, уникальный successor `A-<uuid>` с новым fence и без строки `attempt_worktree` (R-81 назван, а не замаскирован), handoff несёт findings и checkpoint; **`retry-budget-exhausted` наблюдается по-настоящему** — через бюджет ревью-петель (`resolveReviewLoopLimit` читает `budget.maxAttempts`, `review-queue.ts:1002-1006`; тест даёт `{maxAttempts: 1}` и получает `needs-attention` + `detail «consumed 1 of 1 review loops»`). Отклонение от буквы дельты 2в (`maxReviewLoops: 1`) — **правильное**: `maxReviewLoops` на этом шве не читается вовсе, и расхождение зарегистрировано новым дефектом R-82. Плюс плечи шага 5 (эскалация молчащей попытки без отзыва; восстановление по lease/epoch).

**Числа отчёта воспроизводятся.** Из `gate.log`: 1427/1427/0/0, `duration_ms 631182`, все `EXIT[...]=0`. Статический подсчёт объявленных тестов совпал с §2 отчёта **по всем одиннадцати** названным файлам (7, 7, 6, 17, 6, 7, 6, 11, 17, 74, 32); мои мутационные прогоны независимо воспроизвели `beads 74`, `attempt-head-pin 7`, `review-evidence-witness 6`, `runtime-delivery 6` (и ровно те же три красных теста (а),(б),(г) в W-DELIVERY). «33 записи `git status` до гейта» — сходится с моим замером 24 `M` + 9 `??` (мастер-план правился уже после гейта). Перепрогон `check-plan-citations` и `ledger-sync --strict --scope repository-only` на **текущем** дереве (после правок `.md`) — оба exit 0.

**Границы держатся.** `packages/core/**`, `packages/execution/src/review-queue.ts`, `packages/controller/src/admission-routing.ts`, `pnpm-lock.yaml`, `packages/execution/src/schema.ts` (миграций нет — аллокации не двигались), `packages/worktree-adapter/**` (правка не потребовалась), `tests/lib/**`, `scripts/smoke.mjs`, `tests/scheduler-events.test.mjs`, `tests/app-store.test.mjs`, `tests/instance-migration.test.mjs`, `tests/worktree.test.mjs`, `tests/adapters.test.mjs` — не тронуты; пины `TASK_GRAPH_CAPABILITIES` в beads-тесте (`:212`, `:221`, `:1000`) не двигались (единственная гунка — аддитивная вставка 121 строки в конец). Живой профиль и леджер доски не адресованы на запись (mtime леджера доски — 10:01:34, до шага); модельных вызовов и живых сессий нет.

**Процессная честность.** Статус отчёта — `READY_FOR_REVIEW`, а не «принято»; границы названы (живой рантайм за тумблером, `kind='diff'` без писателя, `changes-requested → ready` без писателя, сеттлмент и голова — две транзакции, `TURN_STATE_UNKNOWN` как `details.reason`, ревизия workflow — слоя конфигурации, `awaiting-review` из beads читается как `reviewing`, `MW-071` закрыта частично, CI не запускался); самоприёмки нет; новые дефекты R-79…R-82 заведены в §16 (`01-MASTER-PLAN.md:593-596`), R-78 не понадобился и это сказано.

---

## 5. Невоспроизводимые утверждения отчёта

1. **«+45 к шагу 7 (1382)»** (slice §2) — база не прогонялась; воспроизведён только итог 1427 из `gate.log`. Статическая сумма объявленных тестов по 128 файлам даёт 1384 (разница +43 — динамически порождаемые тесты), поэтому «+45» — производное утверждение, а не измерение этого ревью.
2. **«`tests/boundaries.test.mjs` 32/32»** — в `gate.log` имён файлов нет (`--test-isolation=none` печатает плоский список), строка `boundaries` в логе не встречается. Подтверждено косвенно: объявлено ровно 32 теста, общий прогон дал `fail 0 / skipped 0`.
3. **Гейт измерен на снимке 23:48–23:50**, после чего Lead правил `01-MASTER-PLAN.md`, `README.md`, `.work/plan-v0.3/README.md`. Для `check-plan-citations` и `ledger-sync` я перепрогнал на текущем дереве (0/0); `typecheck`/`build`/`smoke`/полный набор на текущем снимке **не** перепрогонялись — исходники при этом байт-идентичны базовому снимку (SHA256 пяти ключевых файлов + `git status` по всем прочим).
4. **«25 отслеживаемых файлов изменено, 9 новых»** (slice §2) — верно для снимка после правки мастер-плана, но на конец ревью 27/11 (§3, F5).
5. **§5.10 отчёта о корневом `README.md`** — на момент ревью в нём уже есть «Клаузула обоснования (шаг 8)» с `failedRunAccepted`; формулировка устарела (F5).
6. **«8 аллокаций» (slice §2, §4)** против «7» в пинах FREEZE §5 — расхождение объясняется шагом 5 (`пин 7→8` назван в §16), `scripts/smoke.mjs` не менялся; сам пин я по коду не перечитывал, только по неизменности файла и зелёному `EXIT[smoke]=0`.
7. **CI не запускался** — названо самим отчётом; я тоже не запускал (`.github/workflows/ci.yml` прочитан, порядок шагов и явный охват сверки корректны, но YAML внешним линтером не проверялся).
8. **Реальная платформенная идемпотентность и семантика `steer`** — проверены на скриптовом стенде; я подтвердил только **цитаты** DSH-источников (см. §2), а не поведение живого хоста.

---

## 6. Что осталось непроверенным и почему

1. **Полный `pnpm run check` одним прогоном и повторный `typecheck`/`build` на текущем снимке.** Не запускал: дорого, а исходники и бандлы после моих мутаций восстановлены побайтово (SHA256) и пересобраны; канонический прогон уже сделан Lead'ом на том же снимке кода.
2. **Живой рантайм, живые сессии, модельные вызовы, живой профиль `$DSH_HOME`** — вне объёма шага и по решению владельца (тумблер `attemptRuntime='off'`).
3. **CI-прогон и пин `bd` 1.3.0 в CI** против локального 1.3.1: тесты beads-привязки объявлены `{ skip: !HAS_BD }`, на CI с другим `bd` они могут скипаться — поведение на CI не проверено.
4. **Отчёты слотов** (`.tmp/runtime-composition/*-slice*.md` и `w-e2e-*`) я не читал: контракт шага — FREEZE + отчёт Lead'а + исходники; любое утверждение слотов проверено по источникам и гейту, а не по их пересказу.
5. **Динамически порождаемые тесты** (43 сверх статических объявлений) не разобраны поимённо; итог 1427 подтверждён логом, а не пересчётом.
6. **Мутации шага 8, выполненные слотами** (10 строк в slice §3), я не повторял целиком — свои пять (m1…m5) дали независимое подтверждение для четырёх из них и одно новое наблюдение (F2).
