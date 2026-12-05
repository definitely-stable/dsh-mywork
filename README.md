# dsh-mywork

MyWork — плагин для DeepSeek Harness (DSH), который ведёт длительную работу
нескольких агентов: команды и роли, граф задач, попытки и lease, контекст,
review, память и доска. Текущая реализация охватывает foundation и execution
pipeline этапов 0–4: durable state, planner/scheduler policies, worker, verification
gates, независимый review и integrator уже реализованы как отдельные runtime
компоненты. Цепочка scheduler → worker → review → integrator проверяется на
runtime-композиции; реальный запуск попыток включается явно через `attemptRuntime`.
В этапе 5 уже реализованы snapshot/SSE доски, перенос карточек и сохранение их
положения. Команды оператора B-37 реализованы в T08; их эксплуатационная приёмка
и оставшиеся задачи этапа 5 ведутся в [плане продолжения](.work/plan-v0.3/24-STAGE5-CONTINUATION-2026-11-02.md).

**Текущий статус (2026-11-20):** идёт кампания 29 — миграция на DSH `0.2.2-rc.5`; M0–M3 приняты, live-GUI переключён на цель (см. §«Статус платформы DSH»), приёмка P-24 и M4 идут. **Stage 5 не закрыт**: открыты T05 (остаток), T09 (объявленные границы), T10 GUI published evidence/deep link, T17; актуальный оперативный срез — [план 24 §1.1](.work/plan-v0.3/24-STAGE5-CONTINUATION-2026-11-02.md), evidence кампании — [.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/](.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/).

Исправления ревью Stage 5 от 2026-11-06: lease fencing интеграции и recovery,
adoption неопределённого reviewer run в той же сессии и отключение медленного SSE
с обновлением snapshot при reconnect. [Отчёт и проверки](.work/plan-v0.3/evidence/stage5-review-fixes-2026-11-06/REPORT.md).

Продолжение Stage 5 от 2026-11-07: закрыты хвосты T05-C (стоимость запросов по
rate-таблице маршрутов, doctor книги запросов, provider-retry envelope, derived
workspace-day ledger), code-милстоун T09 (шесть work types ADR028 объявлены,
`done` требует проверенных FinishCriteria, исполняется только `code`) и T10
(батчевые facts карточки, живые session links, детали единственного инспектора и
bounded evidence route). [Отчёт кампании, ревью и gate](.work/plan-v0.3/evidence/stage5-tails-2026-11-06/REPORT.md).

Полный T09 от 2026-11-09 (план 28): все шесть work types исполняются, пять
non-Git типов интегрируются без Git-commit/merge — artifact-publish для
research/analysis/document, manual-receipt для manual, none для non-git-ops; для
них работает immutable/versioned `artifact_publish` ledger с CAS/replay,
publish/manual-receipt runtime и обязательный `work-acceptance` HumanDecision
(новая CHECK-миграция), а durable work-type plan и `resumeWaiting`-проверка не
дают молча исполнить сменившийся тип. Six-type headless E2E с реальными
artifacts и human receipt зелёный. [Отчёт кампании, ревью и gate](.work/plan-v0.3/evidence/t09-full-2026-11-08/REPORT.md).
Открытыми остаются ADR028:403 no-worktree исполнение `non-git-ops`, non-diff
review path, verification-name evaluator, expiry re-request acceptance,
HTTP/CLI-публикация (T17) и GUI published evidence; остаток T05-C и остальные
задачи Stage 5 ведутся по плану 24 §1.1 и кампании 29 (статус выше, 2026-11-20).

**Срез 2026-11-26 (план 31):** T17 закрыт в безопасном объёме — doctor с
schema/seams/runtime-node, когерентный snapshot-экспорт с строгой проверкой
manifest, repair с dry-run без checkpoint и commit после backup, retention только
terminal board ops/delivered outbox/inbox dedup, локальный CLI
`scripts/mywork-ops.mjs` (export/verify-export/backup/repair/retention) и
HTTP-маршрут публикации evidence. T09: `non-git-ops` исполняется без worktree,
non-diff review допускается, verification-name evaluator включается явно,
expiry re-request получил HTTP-маршрут. T10: published evidence виден в
инспекторе с timestamp, глубокий deep link честно сообщает «нет на этом снимке».
Открыты и требуют решения владельца: import (D-31-1), удаление artifacts/audit
без legal hold (D-31-2), profile/quota doctor (D-31-3), archived deep link и
живая браузерная приёмка (D-31-4), глобальное включение verification (D-31-5).
Stage 5 не закрыт. [План 31](.work/plan-v0.3/31-STAGE5-REMAINDERS-CLOSURE-2026-11-26.md),
[evidence](.work/plan-v0.3/evidence/stage5-remainders-2026-11-26/REPORT.md).

**Срез 2026-11-27 (план 32, owner-gated closures):** D-31-1…D-31-5 закрыты в
объявленном объёме. Import — **derived-copy** (`imp-…` ids, `artifact_import`,
audit не импортируется, CLI `import`), authoritative restore остаётся coherent
DB backup. Retention получил legal-hold таблицу, консервативный предикат
публикаций/review/decisions/context/checkpoint/gate/unresolved и явные
`--delete-artifacts`/`--delete-audit` (backup-first, dry-run по умолчанию); audit
удаляется только через собственный tombstone. Doctor читает profile fingerprint
с baseline на mount и считает quota failures из call journal. T10 получил
server-side `tombstone`-маркер задачи (`GET /api/mywork/v1/board/task`), честные
archived/absent/unknown notice и headless-Chrome приёмку
(`scripts/browser-acceptance.mjs`). `enforceVerification` включён глобально по
умолчанию; `false` — явный исторический opt-out. Stage 5 не закрыт: T05-остаток,
T11/T12/T14/T19/T20 и live visual acceptance остаются следующими кампаниями.
[План 32](.work/plan-v0.3/32-OWNER-GATED-CLOSURES-2026-11-27.md),
[evidence](.work/plan-v0.3/evidence/owner-gated-closures-2026-11-27/REPORT.md).

**Срез 2026-12-03 (план 33, T11 performance):** board read path измерен на
pinned Node 24.22.1 / SQLite 3.53.4 / bd 1.3.4 / Chrome 158. Warm p95 при 2000
карточках: projection+JSON ≈7.8 ms, facts SQL ≈7.2 ms, browser apply ≈1.6 ms,
browser commit ≈46.3 ms — все цели T11 выполнены. Cold 2000 commit снижен с
≈1.5 s до ≈142 ms измеренным `content-visibility` containment без новой
зависимости и без виртуализации. SSE slow-client теперь держит один latest
invalidate до `drain` и закрывает поток по 30-секундному stall bound; projection
memo пишет только lease-holder, stale epoch не двигает `board_view`; конкурентные
Beads-биндинги одной задачи сериализуются в процессе (метаданные CLI без CAS —
граница записана). `bd list/get` на этой инсталляции ≈1–3 s на процесс — это
backend/transport cost, не projection; remote SLO остаётся отдельным замером.
Canonical gate: exit 0, **2837/2837**, plan/ledgers PASS; независимое ревью и
delta-проверки не оставили открытых BLOCKER/MAJOR. Приёмка T11 и live visual
acceptance остаются за владельцем; T12/T14/T19/T20 и Stage 5 не закрываются.
[План 33](.work/plan-v0.3/33-STAGE5-T11-PERFORMANCE-2026-12-03.md),
[evidence](.work/plan-v0.3/evidence/stage5-t11-2026-12-03/REPORT.md).

Ревью перед этапом 5 от 2026-10-15: [.work/plan-v0.3/evidence/pre-stage5-review-2026-10-15.md](.work/plan-v0.3/evidence/pre-stage5-review-2026-10-15.md).
Там зафиксированы исправления, регрессионные проверки и оставшиеся границы
приёмки. Этап 5 выполняется отдельно по мастер-плану.

План и рабочие материалы лежат в отслеживаемом Git каталоге `.work/`:
архитектура, план исполнения, карточки задач и отчёты. С 2026-10-03 корпус
`.work/plan-v0.3` является входом `check:plan` и проверяется в CI; runtime-данные
MyWork и содержимое живого профиля туда не входят. `.work/` не является частью
поставляемого пакета.

## Структура

```text
packages/contracts     @dsh-mywork/contracts       — доменные контракты, порты, словари и матрица authority §8
packages/core          @dsh-mywork/core            — чистые политики: переходы состояний, конфигурация §6 и Team Work §13, граф, routing §29, бюджет §30, Context Fabric §21, память §23, skills
packages/storage       @dsh-mywork/storage         — durable state: SQLite, schemaVersion, миграции, outbox/inbox, retention
packages/evidence      @dsh-mywork/evidence        — Artifact Store и Audit §32–§34 (append-only by default; explicit retention tombstone)
packages/lease         @dsh-mywork/lease           — controller lease §5.3, монотонный epoch и lifecycle §16.1/§49
packages/adapter-sdk   @dsh-mywork/adapter-sdk     — каталог портов §36, registry и capability negotiation §37/§44, conformance kit §39, ошибки и fakes
packages/planner       @dsh-mywork/planner         — staged plan mutation, BlockerResolutionGate и recovery §9/ADR024
packages/scheduler     @dsh-mywork/scheduler       — детерминированный планировщик §20 и fairness по workspace
packages/execution     @dsh-mywork/execution       — claim saga §9, воркер §17/§22, адмиссия гейтов §19, review-очередь §24, интегратор §25
packages/gate-runner   @dsh-mywork/gate-runner     — прогон гейтов §19: вердикт на точный head, лог как артефакт
packages/worktree-adapter @dsh-mywork/worktree-adapter — единственное место, где исполнение запускает git: worktree попытки §19
packages/memory-native @dsh-mywork/memory-native   — native и disabled memory providers §23.8
packages/beads-adapter @dsh-mywork/beads-adapter   — Beads TaskGraph adapter и memory provider §37/§39
packages/controller    @dsh-mywork/controller      — Cordis-плагин: runtime root, app, heartbeat, deployment
packages/web           @dsh-mywork/web             — клиентская половина панели (native slots, мост темы, ru/en)
tests/                 доменные тесты (node:test, без LLM; часть тестов поднимает процесс-потомок)
scripts/               smoke, локальная упаковка, проверка изолированного профиля, сборка под локом
```

Границы слоёв проверяет `tests/boundaries.test.mjs`: он обходит все пакеты и
читает **реальные импорты собранных бандлов**, а не подстроки исходников, поэтому
незаявленная зависимость падает на нём, а не в рантайме. Домен (`contracts`,
`core`) не импортирует DSH, Beads и конкретные memory-провайдеры; бандл
`packages/execution` собирается ровно с одним внешним импортом `node:crypto`,
поэтому процессы запускают только `gate-runner` и `worktree-adapter`. Пакеты пока
`private`: публикация в реестр не выполняется и требует отдельного решения
владельца.

Домен описан контрактами (Task/Attempt/Review, Role/Blueprint/Identity,
revisions, `OperationMeta`, `Result`/`MyWorkError`, event envelope, матрица
authority §8) и чистыми переходами состояний в `core`: переход либо возвращает
следующее состояние с событиями, либо типизированную ошибку (`STALE_REVISION`,
`STALE_FENCE`, `LEASE_LOST`, `TASK_CONFLICT`, `UNSCHEDULABLE`, `SECURITY_DENIED`).
Домен не импортирует DSH, Beads и конкретные memory-провайдеры — это проверяется
тестом `tests/boundaries.test.mjs`.

## Конфигурация и Team Work

Рабочая область конфигурируется в одном из режимов §6: `global` (использует
глобальные Team, workflow, blueprints, memory routes и pool policies), `isolated`
(владеет своими namespace'ами Team Work, Task Graph и memory, настройками
workflow, ревизиями агентов и лимитами) и `inherit` — режим по умолчанию,
который применяет цепочку overlays `platform-default → global → team → workflow →
workspace → task`. `core.resolveWorkspaceConfig` сводит цепочку в одно
resolved-состояние: объекты (blueprint-пины, лимиты §14, namespace'ы) сливаются по
ключам, скаляры и массивы заменяются верхним слоем. Слой, которому режим не
делегирует домен (workspace-слой в `global`), — типизированный отказ
(`CONTRACT_MISMATCH`), а не молчаливое игнорирование; runtime-namespace
workspace-scoped в любом режиме (§52), поэтому его не может задать ни один слой
(`SECURITY_DENIED`).

Resolved-состояние получает `ConfigRevision`: реестр `createConfigRevisionRegistry`
выдаёт номер по каноническому fingerprint'у, поэтому одинаковое состояние
сохраняет ревизию, а изменённое получает следующую. При admission попытки
`core.resolveAttemptRevisions` фиксирует набор ревизий (§35) — опубликованная
позже ревизия blueprint'а влияет только на следующий запуск, а runtime-дескриптор
и сессия остаются на попытке, не на durable identity (ADR-004). Границы
зависимостей графа задач проверяет `core.assertWorkspaceLocalEdges`: ребро между
workspace'ами запрещено (§52), а artifact/reference-ссылки — нет.

## Права и границы (§31)

Права роли применяются в runtime, а не просьбой в prompt: каждая операция
проходит через `core.authorizeOperation`, у которого ровно два входа — грант
(`AuthorizationContext`: permissions blueprint'а, один workspace, действующая
политика harness) и запрос операции (`OperationRequest`: домен §31, действие,
workspace, необязательные path и credential reference). Ни промпт, ни запись
memory не могут расширить грант: в этих схемах нет полей, куда они могли бы
попасть, а лишнее поле — отказ (`TypeError`), а не молчаливое игнорирование.

Обязательное право выводится из пары `domain.action` по таблице
`OPERATION_PERMISSIONS`, а не передаётся вызывающим, поэтому запросить «право
послабее, чем нужно операции» нельзя. Неизвестная пара — отказ
(`unknown-operation`): неизвестная capability не даёт разрешения. Право вне
гранта — тоже отказ (`permission-missing`), а не эскалация. Политика harness —
второй потолок: для файловых и shell-эффектов `HARNESS_POLICY_CEILING` не даёт
авторизовать то, что платформа всё равно отклонит (`harness-policy`).

Границы workspace проверяются текстово и до файловой системы: `isWithinRoot`
канонизирует путь (разделители, `.`, `..`), сравнивает посегментно — поэтому
`C:\ws-evil` не внутри `C:\ws` — и отказывает при выходе за `workspaceRoot`
(`path-escape`) или за worktree попытки (`worktree-escape`). Сегмент, который
Win32 всё равно обрежет (заканчивается на `.` или пробел), тоже отказ: иначе
сравнивался бы один путь, а открывался другой. Операция, которая трогает
файловую систему (`filesystem.*`, `git.*`), обязана назвать путь: без пути
проверять нечего, поэтому такой запрос отклоняется (`path-missing`), а не
авторизуется. Абсолютный путь в общий checkout вместо своего worktree — это и
есть escape; относительный путь разрешается относительно границы, а в решении
(`AuthorizationDecision.path` + `boundaryRoot`) видно, какой корень проверялся.
Операция в чужом workspace отклоняется (`foreign-workspace`, §52), самоодобрение —
тоже (`self-approval`; идентификаторы сравниваются без учёта регистра и
Unicode-композиции), как и одобрение без личности воркера
(`unverifiable-independence`).

Reviewer по умолчанию read-only, и правило принадлежит *одобрению*, а не флагу:
грант, который может одобрять (`review.approve`), не имеет права держать
`workspace.write`, `git.write` или `shell` — иначе он отклоняется целиком как
дефект конфигурации (`reviewer-write-grant`), а не сужается молча.
`REVIEWER_DEFAULT_PERMISSIONS` содержит чтение, diff, verification и approve.
Схемы закрыты: значение с унаследованными полями (`Object.create`) или с
symbol-полем отклоняется, а лишнее поле — отказ (проверяются и неперечислимые
собственные ключи). Границы этой закрытости названы честно: `Proxy`, который лжёт
про свои ключи, в процессе не поймать, а объект из другого realm (`node:vm`)
отклоняется, потому что «обычность» проверяется по `Object.prototype` этого realm.

Что осознанно **не** входит в границу пути: `mcp.invoke` пути не имеет, поэтому
MCP-инструмент с файловым эффектом ограничен только своим правом и самим MCP-сервером
(MCP-рантайма в дереве ещё нет); `shell` ограничен потолком политики harness и рабочим
каталогом, который привяжет рантайм (MW-015).

Секреты в грант не попадают: `secrets.use` принимает только credential reference
(`assertCredentialReference` отклоняет PEM, JWT — в том числе за `Bearer`, —
вендорские токены, присваивания вида `password=`, hex-ключи от 32 символов и
длинные непрозрачные base64-подобные прогоны как `secret-material`). Проверка
консервативна в обе стороны и это её осознанные границы: ссылка без признаков
секрета принимается независимо от того, какое хранилище она называет
(`dsh:credential/deploy-key`, `op://prod/db-password:prod`), а длинный
непрозрачный идентификатор, смешивающий регистр и цифры, отклоняется, даже если
это просто id. Гейты §28 (release, миграции, production) не решаются правом: гейт
отказывает (`human-gate`), потому что их решает человек.

## Model routing и бюджет (§29, §30)

Политика §13.1 называет `preferred`, `fallback` и `escalation`, а маршрут выбирает
живой каталог: строка контроллера находит сервис DSH `llm`, оборачивает его
(`listProviders` / `listModels` / `resolveModelInfo`, включая вложенный
`context.contextWindow`) в порт `model-catalog` §36 и регистрирует его в
`myworkAdapters`, поэтому policy запрашивает каталог по kind, а не по имени DSH.
`core.routeModel`/`core.selectModelRoute` идут по кандидатам в порядке политики и
различают три отказа, которые ведут к разным решениям: провайдер не
зарегистрирован — `route-absent`; зарегистрирован, но не ответил — `provider-outage`;
ответил кодом DSH `UNKNOWN_MODEL` — снова `route-absent`, а не outage. Окно
контекста берётся из каталога: если оно не опубликовано или меньше требуемого,
кандидат отклоняется (`context-window-undisclosed` / `context-window-too-small`), а
не считается подходящим, и в provenance неизвестное окно остаётся отсутствующим, а
не нулевым.

Escalation — только по явному разрешению запроса (`allowEscalation`), поэтому
значение по умолчанию для разработки `DEVELOPMENT_MODEL_POLICY` —
`opencode-go/deepseek-v4.1-flash` с пустыми `fallback` и `escalation`: платная
frontier-модель не выбирается автоматически. Каждое успешное решение несёт
`ModelRouteProvenance` (фактический маршрут, роль в политике, триггер §29, окно и
все рассмотренные кандидаты), так что маршрут нельзя получить без записи о нём;
сохраняет эту запись путь admission (MW-014/MW-015).

§30 реализован как `core.decideBudgetAdmission`: восемь лимитов
(`maxTokensPerTask`, `maxCostPerTask`, `maxAttempts`, `maxReviewLoops`,
`maxPlannerCalls`, `maxOptimizerCostPerDay`, `workspaceDailyBudget`,
`providerDailyBudget`) проверяются в порядке §30, и первый сработавший возвращает
`limit`, `scope`, `declared`, `used`, `requested` и причину. Граница включительная:
расход, ровно попадающий в потолок, допускается, следующий — нет. Неизвестное не
становится нулём: `core.readCallTokens` даёт `unknown` с причиной, если провайдер не
сообщил usage, `core.modelCallCost` — если у маршрута нет тарифа, а сама сумма
остаётся неизвестной (`addAmounts`). Такой лимит становится непроверяемым, и
admission по нему отклоняется с `limit-unverifiable` (или `scope-not-measured`,
если для scope не передан ledger), а не проходит «на всякий случай»; запись о
расходе (`core.chargeConsumption`) записывает пропущенное измерение как `unknown`,
а не как ноль, поэтому «потратили, но не записали» не растворяется в ленте.
Имена лимитов — закрытая форма: опечатка в имени (`maxTokensPerTasks`) —
`TypeError`, а не «лимитов не объявлено». Что делать с исчерпанным бюджетом —
pause, escalate или human decision — решает caller: в §30 это политика workflow, а
не решение бюджетного гейта.

Проверки: `tests/routing.test.mjs` (каталог, outage против отсутствия маршрута,
граница окна, withheld escalation, привязка к реальному `llm`) и
`tests/budget.test.mjs` (граница лимита, неизвестные usage/cost, остановка
admission). FakeProvider — `FakeModelCatalog` в `@dsh-mywork/adapter-sdk/testing`.

## Context Fabric и snapshots (§21, §35, §53)

§21.1 отдаёт весь model-visible context одному владельцу. Провайдеры возвращают
*кандидатов* и тела, и у порта `context-provider` нет метода, который что-либо
публикует: `ContextProviderPort` — это `capabilities` / `discover` /
`materialize`, а в prompt контекст попадает только через
`core.assembleContextPrompt`, который принимает исключительно
`ContextSnapshot`. Провайдер, которого нет в замороженном snapshot, вставить
ничего не может — это свойство конструкции, а не соглашение.

Конвейер односторонний: `core.discoverContext` → `core.decideContextAdmission` →
`core.materializeContextSnapshot` → `core.verifyContextSnapshot`. Discovery
опрашивает все привязки и записывает по одному наблюдению на провайдера;
недоступный провайдер не срывает проход (его отказ остаётся в `detail`), а
провайдер, не ответивший про capabilities, не получает ни одного вопроса.
Классы, о которых просил запрос, фильтрует сам Fabric, что бы адаптер ни сделал с
запросом.

Бюджет §21.6 считается от реального маршрута: `resolveContextBudget` применяет
доли политики к окну, которое опубликовал выбранный route, и сначала удерживает
`workingReserve` и `safetyReserve` — то, что нужно попытке, чтобы работать и
вообще ответить. Политика по умолчанию — числа §21.6 как они есть
(`DEFAULT_CONTEXT_POLICY`). Маршрут, не опубликовавший окно, не получает бюджета
вообще (`context-window-undisclosed`): неизвестное окно не читается как
нулевое, ровно как неизвестная сумма §30.

Mandatory-контекст (`policy`, `role-contract`, `task-contract`) выбирается при
любой релевантности, но не подрезается: превышение потолка `mandatory.maxFraction`
блокирует admission (`mandatory-overflow`, код `CONTEXT_BUDGET_EXCEEDED`), а
превышение assembly-бюджета — `reserves-overflow`. Неизмеримое или непроверяемое
mandatory-контекст тоже отказ, а не «пройдёт на всякий случай»:
`mandatory-tokens-unknown` без оценки токенов и `mandatory-unverifiable` без
revision и content hash. Явный ноль токенов — измерение пустого элемента, а не
ошибка: «не измерено» это отсутствие поля. Опциональные items берутся в порядке
ранга (заявленная релевантность, затем более дешёвый, затем uri — порядок не
зависит от того, в каком порядке ответили провайдеры) и удерживаются целевыми
долями `workspaceCanon` / `memory` / `dependencies`; остаток assembly-бюджета
доступен классам без своей цели. Один uri — один item: два провайдера вправе
адресовать один элемент (native и внешний memory-провайдер по §62 пп. 25–26), и
повторный претендент записывается в `dropped` как `duplicate-uri`, а не удваивает
расход и не срывает попытку. Время материализации обязательно: решение, принятое
против выдуманных часов, — другое решение.

L2 загружается только по запросу: `requestedFullContent` называет uri, тела
которых нужно получить, остальные items остаются на уровне discovery и
рендерятся ссылкой. Если тело уже пришло при discovery на уровне L2, порт не
спрашивается вовсе — иначе провайдер, честно объявивший
`onDemandMaterialization: false`, отказывал бы в теле, которое Fabric уже держит.
Тело, которое провайдер не отдаёт — нет привязки, нет `onDemandMaterialization`,
отказ порта, устаревшая revision или **ответ на более низком уровне, чем
запрошено**, — отказывает snapshot целиком (`materialization-failed`): молчаливого
понижения до обзора нет, и метка уровня в снапшоте всегда описывает то, что
реально пришло. Тело, оказавшееся больше запланированного — сверх assembly-бюджета
или сверх целевой доли своего класса, — отказ `materialized-overflow`.

Trust решает размещение, а не отбор. `instruction` получает только класс из
`INSTRUCTION_CONTEXT_CLASSES` с trust ровно `trusted`; всё остальное — `data`,
включая untrusted mandatory-контекст (`downgraded: true`), потому что «показать
как данные» и «сказать, что делать» — разные вещи. Данные рендерятся в
ограждённой секции, и токен ограждения нейтрализуется **во всём, что пришло от
источника**: в теле, а также в uri, source, классе и revision, которые Fabric
подставляет вокруг него. Ограждение, стерегущее только тело, обходится
метаданными — источник, собравший uri из своих данных, закрыл бы секцию и
продолжился бы как обычный текст промпта.

Snapshot §21.7 замораживается целиком (`deepFreeze`), фиксирует revisions
(`task`/`role`/`blueprint`/`workflow` + per-skill), маршрут, tool surface, хеши,
оценки токенов, отброшенных кандидатов с причинами и provenance каждого item;
fingerprint — канонический вид, из которого реестр чеканит revision семейства
`context-snapshot` (§35). Маршрут копируется в снапшот, а не кладётся по ссылке:
заморозка снапшота не должна достигать объектов вызывающего. Повторная
материализация не переписывает snapshot: `verifyContextSnapshot` сравнивает
замороженные revision/hash с тем, что источник говорит сейчас, и различает три
состояния наблюдения — строка («источник опубликовал это»), `null` («источник не
публикует там, где снапшот заморозил значение» → дрейф `unverifiable`) и
отсутствие поля («вызывающий не смотрел» → не доказательство ни в какую сторону).

Проверки: `tests/context.test.mjs` (бюджет от окна, граница потолка, ранжирование
и цели, L2 по запросу, downgrade по trust, неизменяемость snapshot, drift).
Fake — `FakeContextProvider` в `@dsh-mywork/adapter-sdk/testing`.

## Controller lease и lifecycle (§5.3, §16.1, §49)

Одновременно менять runtime state одного installation scope имеет право ровно
один Controller (§5.3). Это право — строка `controller_lease` в
`$DSH_HOME/dsh-mywork/state/controller.sqlite`: `@dsh-mywork/lease` выдаёт его
через compare-and-set внутри одной транзакции, поэтому два контроллера,
одновременно претендующие на истёкший lease, не могут оба увидеть успех —
проигравший получает `held-by-other`, потому что его `UPDATE` не меняет ни одной
строки.

`epoch` — токен failover. Он увеличивается при каждой передаче лидерства, в том
числе когда тот же инстанс переполучает lease после собственного истечения,
поэтому epoch вытесненного контроллера навсегда строго меньше текущего. Понижение
epoch запрещено триггером базы, а не только кодом слоя, так что обойти это
внутри БД нельзя. Проверка `holdsLeadership(scope, instanceId, epoch, at)`
требует и личность, и epoch: одного epoch недостаточно, потому что проигравший
претендент видит epoch победителя.

Lifecycle следует порядку §16.1: `activate()` получает lease, открывает stores и
выполняет reconcile, и только потом открывает admission. Контроллер, которому
лидерство не досталось, переходит в `passive` и не открывает ничего. `dispose()`
идёт в обратном порядке — сначала закрывает admission, затем stores и лишь потом
отдаёт lease, — чтобы преемник не начал писать, пока предшественник ещё
завершает мутацию. Всё это работает без открытой вкладки: lifecycle запускается
активацией плагина, а истечение lease видно по durable-состоянию, а не по
событию UI. Провалившаяся активация возвращает lease, чтобы не блокировать
здорового преемника до истечения.

## Конвейер исполнения (§9, §17, §19, §21–§25)

Попытка проходит путь admission → claim → worktree → снимок контекста → сессия →
оседание, и порядок этих шагов — часть контракта, а не деталь реализации (§22,
§9). База фиксируется **до** создания попытки, поэтому у репозитория без коммита
отказывает `EMPTY_REPOSITORY`: скрытого первого коммита не появляется, и изоляция
не пишет в общий checkout. Воркер не имеет власти над графом — он никогда не
переводит задачу в `done`; повторный запуск по тому же attempt отвечает из записи,
не открывая вторую сессию, а поздний результат отвергается `STALE_FENCE`. Каждый
выход оседает ровно один раз: оседание — durable-строка, а не счётчик вызовов.

Изоляцию даёт `@dsh-mywork/worktree-adapter` — единственный пакет, запускающий
`git`. Worktree режется от зафиксированного `baseSha`, а `cleanup` отказывается
удалять грязное и чужое.

Гейты §19 — типизированные вердикты, а не строки лога: `pass` единственный
вердикт, допускающий review, поэтому отсутствующий инструмент, таймаут и
отменённый прогон не могут быть приняты за успех. Вердикт принадлежит точному
head: сдвинувшийся head обесценивает вердикты (`GATE_HEAD_MOVED`), а пустая
политика — типизированный отказ `GATE_UNCONFIGURED`, не «пропуск». Воркер
записывает каждый вердикт артефактом `gate-result` до того, как отчёт о
завершении станет возможен, и при отказе или красном обязательном гейте попытка
оседает как `failed`; очередь review отказывает без полного зелёного набора
обязательных гейтов (`REVIEW_GATES_MISSING`). Сам `packages/execution` процессов
не запускает: порт `AttemptGatePort` инъецируется, а исполняет его `gate-runner`.

Review §24 — отдельная очередь с отдельным исполнителем: ревьюер с тем же
`agentId`, что и воркер, отвергается `SECURITY_DENIED`, сессия ревьюера read-only,
а одобрение, чей head сдвинулся, не интегрируется как одобренное
(`STALE_APPROVAL`). Интегратор §25 закрывает граф только за пройденными гейтами и
одобренным review, а конфликт слияния даёт наблюдаемый исход, не молчаливый
`done`.

**Четыре честные правки конвейера (шаг 8, 2026-10-05).** Привязку попытки пишет
**проекция §9**, а не граф: у порта появилась необязательная операция
`bindAttempt?` с предусловием ревизии, и она вызывается **всегда** — отсутствие
операции у бэкенда композиция превращает в типизированный отказ, а не в тихую
потерю (ADR-035). Голова попытки **читается в момент гейтов** и она же становится
пином, поэтому попытка с коммитом больше не получает ложный `GATE_HEAD_MOVED`, а
тот же SHA оседает в `attempt_worktree.head_sha` при завершении попытки
(`readHead` монтируется в воркер вместе с гейт-портом). Пакет доказательств ревью
собирается **из ссылок, произведённых прогоном**: запись запуска несёт
`artifactRefs` вербатим, шов `ReviewEvidencePort` получает их, а без ссылок
запрос ревью отказывает до walk — композиция ничего не реконструирует из
durable-состояния и не выдумывает байты. И у скомпонованного пути есть **вход у
развёртывания**: `MyWorkApplication.reviewPath.rule`, `.integration.integrate` и
`.finalize` делегируют подсистеме и при её отсутствии возвращают типизированный
отказ — вызывающему больше не нужно собирать те же фабрики над тем же
durable-состоянием самому.

## Runtime state

Runtime-данные не лежат в репозитории: `@dsh-mywork/storage` открывает SQLite под
`$DSH_HOME/dsh-mywork/state/` (§7 архитектуры), в WAL, с явной версией схемы
(`PRAGMA user_version`) и журналом миграций. Мутация и события, которые она
породила, коммитятся одной транзакцией (`BEGIN IMMEDIATE`), а потребитель
записывает `eventId` в `inbox_dedup`, поэтому повторная доставка события не
применяет эффект второй раз. Тесты поднимают свои базы во временных каталогах и
живого профиля DSH не касаются.

## Правила приёмки карточек (D19)

Карточка переводится в `done` **только если** все её исполнения имеют
`result = succeeded`. При наличии `failed` карточка остаётся `todo` либо
переводится в `failed`, а в отчёте появляется строка-обоснование с `sessionId`
упавшего прогона. Правило применяется вперёд: карточки, закрытые до D19, не
переоткрываются.

**Клаузула обоснования (уточнена 2026-10-05, шаг 8).** `done` с `failed`-исполнением
допустимо **только** при наличии строки-обоснования: поле `failedRunAccepted` в записи
карточки либо строка-обоснование во внешнем документе, поданном гейту. Без неё
расхождение — находка, а не «иное прочтение»: непокрытое обоснованием падение держит
карточку красной.

Машинный носитель — `scripts/ledger-sync.mjs` (F-27): он делит `failed`-исполнения на
`done`-карточках на `doneViolations` и `justifiedViolations`, обоснования читает из
документа (`--justifications <файл>`) и в режиме `--strict` завершается кодом 1 при
непокрытом нарушении. С шага 8 скрипт **подключён к гейту** — `pnpm run check:ledgers`
и шаг `build-test` в CI — с **явным охватом**, печатаемым в строке вердикта: без
леджера доски (`--scope repository-only`, случай CI и любого чужого клона) проверяется
воспроизводимая половина — согласие `tasks.json ↔ INDEX.md` и производность `INDEX.md`
— и гейт называет это, а не молчит; с леджером доски (`--scope full`) сверка идёт
целиком. Явно запрошенный отсутствующий источник — код 2: опечатка не делает половинку
гейта зелёной.

**Остаётся незакрытым (R-10, R-12):** поля `failedRunAccepted` в схеме `tasks.json`
пока нет — обоснование подаётся внешним документом; сверка `done`-**множеств** между
тремя источниками в гейт не включена, потому что §4.4 требует сначала
переклассификацию «DONE по отчёту» против `planned`; 19 из 20 записей §3.24 в
`tasks.json` не перенесены.

## Требования

- Node.js 24.22.1 — закреплённый production runtime (`engines`: `^24.22.1`; версии выше пина не считаются проверенными). Node 22.19.0 поставляет SQLite 3.50.4 без исправления [WAL-reset](https://sqlite.org/wal.html#walreset) (3.51.3, backports 3.50.7/3.44.6) и для production не принимается: линия Node 22 — только историческая, а не поддерживаемый или production runtime; CI держит её только как negative job `node22-refusal`. `node scripts/check-runtime.mjs` (`pnpm run check:runtime`, первый шаг `pnpm run check`) печатает fingerprint runtime и отказывает Node вне линии 24 или ниже пина, а также небезопасному SQLite. `verify:profile` этот гейт пока не вызывает: подключение runtime-гейта к release doctor — задача T17.
- pnpm 12.4.2 (пин в `packageManager`)

### Статус платформы DSH

Единый источник цели — `scripts/dsh-target.mjs` (`TARGET_VERSION`, `SUPPORTED_RANGE`); манифесты, CI, тесты и citation-гейт проверяются против него.

| Роль | DSH | Что это значит |
|---|---|---|
| **target** | `0.2.2-rc.5` (tag `dsh-v0.2.2-rc.5`, commit `9c2670d3…`) | цель кампании 2026-11-19: бандлы `controller`/`web` объявляют диапазон `^0.2.2-rc.5` (top-level `engines.dsh` и peer `@deepseek-ai/dsh`); exact-пин CLI в CI — `0.2.2-rc.5` |
| **staging** | `0.2.2-rc.5` | отдельный source-checkout точного commit; принят в кампании 29 (P-17/P-19/P-21) — это не production-приёмка |
| **live** | `0.2.2-rc.5` | **cutover выполнен 2026-11-20** (P-23 switch+verify PASS; marker `28AE8D7C…`, downtime 22.4 s, pinned Node 24.22.1, live-профиль repack3): оба бандла MyWork активны. `0.2.0-rc.2` — историческая клауза прежнего launcher'а |

Историческая база миграции 2026-10-31 — прежняя цель `0.2.1-rc.5`: она заменена этой кампанией (см. `.work/plan-v0.3/02-PLATFORM-DELTA-0.2.1-rc.5.md`), а выбор цели и следствия дельты зафиксированы в `.work/plan-v0.3/02-PLATFORM-DELTA-0.2.2-rc.5.md`. Cutover, приёмка и откат отслеживаются в `.work/reports/dsh-migration-2026-10-31.md`; план кампании — `.work/plan-v0.3/29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md`. Cutover выполнен 2026-11-20 (P-23 switch/verify PASS, marker `28AE8D7C…`, downtime 22.4 s); post-cutover приёмка — P-24, её evidence — `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/cutover/`.

## Команды

После входа в веб-интерфейс DSH с MyWork откройте `/api/mywork/v1/doctor`.
Отчёт содержит версии Node, DSH и SQLite, результат preflight,
состояние баз и lease, регистрацию taskgraph и последнее наблюдение каталога
моделей, drift профиля и quota failures. Диагностика читает открытые базы,
профиль и сохранённые наблюдения; она не пишет ни в store, ни в профиль.
Deep link к задаче вне snapshot разрешает `GET /api/mywork/v1/board/task?taskId=…`,
который отличает `archived` (tombstone графа) от `absent` и `unknown`.

Локальный операторский CLI (T17) работает без запущенного DSH:

```sh
node scripts/mywork-ops.mjs export --home C:\Users\me\.dsh --out H:\backup\bundle
node scripts/mywork-ops.mjs verify-export --bundle H:\backup\bundle
node scripts/mywork-ops.mjs import --home C:\Users\me\.dsh --bundle H:\backup\bundle
node scripts/mywork-ops.mjs backup --home C:\Users\me\.dsh --out H:\backup\state
node scripts/mywork-ops.mjs repair --home C:\Users\me\.dsh --board-older-than 30d
node scripts/mywork-ops.mjs retention --home C:\Users\me\.dsh --board-older-than 30d
node scripts/mywork-ops.mjs retention --home C:\Users\me\.dsh --delete-artifacts --delete-audit \
  --artifact-older-than 90d --audit-older-than 180d
node scripts/mywork-ops.mjs legal-hold --home C:\Users\me\.dsh --add artifact:art-1 \
  --reason "owner review" --commit
node scripts/mywork-ops.mjs legal-hold --home C:\Users\me\.dsh --release hold-… --commit
```

`repair`, `retention` и `import` по умолчанию делают dry-run; запись требует
`--commit`, а destructive retention и import — ещё и `--backup <пустой-каталог>`.
`legal-hold` без аргументов только читает; `--add`/`--release` требуют
`--commit`, но не backup (они не удаляют evidence). Read-команды работают со
снимком баз, write-команды отказывают, пока жив controller lease. `backup`
копирует и `registry.sqlite`, и `controller.sqlite` с manifest. Import создаёт
**derived copies** (`imp-…`) и записывает `artifact_import`; оригинальные id и
audit bundle не восстанавливаются — authoritative recovery выполняется только из
coherent DB backup. Artifacts и audit удаляются лишь при явных
`--delete-artifacts`/`--delete-audit` и только там, где legal-hold предикат
(публикации, review packages, HumanDecision, context snapshots/checkpoints,
gate evidence, незавершённые attempts/decisions/integrations) их не защищает;
audit дополнительно требует собственный tombstone. Doctor читает profile
fingerprint drift и quota failures из read-only источников.

Пакетный менеджер: `corepack pnpm -r run <script>` (обычный `pnpm` сломан, см. `.work/plan-v0.3/evidence/foundation-01-pnpm.md`). Флаг `-r` обязателен: без него запуск падает из-за вложенного `pnpm` 11.7.0 из `.bin` DSH-чекаута.

Скрипт, который сам запускает `pnpm` (как `verify:profile`), нужно запускать с
shell-free entry менеджера в `npm_execpath`, иначе он возьмёт сломанный `pnpm` из
`PATH`:

```sh
$env:npm_execpath = "$env:LOCALAPPDATA\node\corepack\v1\pnpm\12.4.2\bin\pnpm.mjs"
node scripts/verify-profile.mjs
```

```sh
pnpm install
pnpm run typecheck      # tsc --noEmit по каждому пакету
pnpm run build          # tsdown → lib/ каждого пакета
pnpm run smoke          # воспроизводимый smoke: mount/dispose плагина без LLM
pnpm run test           # доменные тесты (нужен предварительный build)
pnpm run check          # runtime gate + typecheck + build + smoke + test
pnpm run pack:local     # pnpm pack контроллера в .tmp/pack
pnpm run verify:profile # упаковка + установка и boot в изолированном DSH-профиле
```

`pnpm run build` собирает пакеты по отдельности. Controller остаётся
self-contained runtime bundle: `tsdown` инлайнит в него девять рабочих пакетов,
а внешними остаются только `@deepseek-ai/cordis` и node-builtins. Controller —
delivery/composition package, а не SDK surface; ни один workspace-пакет от него
не зависит, поэтому для него отключён bundled DTS-проход. Проверка типов не
ослаблена: `pnpm run typecheck` по-прежнему запускает `tsc --noEmit` для
controller. Это убирает отдельный многогигабайтный declaration graph и не требует
специального heap override в package script.

`pnpm run test` проходит через `scripts/run-tests.mjs` и сохраняет
single-process режим Node test runner: `--test-isolation=none` (Node 23.6+, в
том числе закреплённый 24.22.1). Запасной `--experimental-test-isolation=none`
оставлен только для того, чтобы исторический (negative) runtime Node 22 мог
запустить runner; поддерживаемым runtime Node 22 это не делает. Process-per-file режим намеренно не используется,
поскольку в ограниченном sandbox создание дочернего test process может завершаться
`spawn EPERM`. Сами integration/contract suites при необходимости запускают
контролируемые subprocesses (например Git или Beads); LLM для тестов не требуется.

`verify:profile` создаёт изолированный `DSH_HOME` в `.tmp/verify-profile`,
устанавливает собранный tarball через `dsh plugin --profile <name> add`,
проверяет составленный конфиг и загружает профиль, после чего удаляет
временные данные. Рабочий профиль пользователя при этом не используется.
CLI DSH можно задать явно: `node scripts/verify-profile.mjs --dsh-bin <path>`.

Если `dsh` запускается из исходников и в ограниченном (sandbox) шелле падает
со `spawn EPERM` (esbuild не может создать pipe), укажите собранный CLI:

```sh
node scripts/verify-profile.mjs --dsh-bin <checkout>/apps/cli/lib/bin.js
```

## Плагин

`@dsh-mywork/controller` объявляет `dsh.bundle.patch` и потому становится
слоем профиля после установки:

```sh
dsh plugin --profile mywork add ./dsh-mywork-controller-0.1.0.tgz
dsh --profile mywork --dump-config
dsh --profile mywork
```

Плагин публикует сервис `myworkController` и снимает его при выгрузке
(`ctx.effect`). Строка конфигурации `diagnostics: true` включает одну
диагностическую строку на mount/stop в stderr.

## Адаптеры

Второй сервис плагина — `myworkAdapters` (§44): registry, в который адаптер
регистрирует своё объявление, а policy запрашивает порт по kind и требуемым
capabilities, никогда по имени провайдера. Несовместимая версия контракта
(`memory/v2` при `memory/v1`) и отсутствующая/ложная capability дают явный
отказ: `CONTRACT_MISMATCH` и `CAPABILITY_UNSUPPORTED` из канонического словаря
§42. При выгрузке плагина сервис и все регистрации снимаются вместе с ним.

```ts
// Сервис опубликован контроллером: ctx.get('myworkAdapters') (§44).
adapters.register({
  kind: 'memory',
  id: 'openviking',
  contractVersion: 'memory/v1',
  capabilities: { retain: true, recall: true, reflect: false },
  create: () => new OpenVikingAdapter(ctx),
})
```

Каталог портов §36, правила совместимости версий, conformance kit §39 и
детерминированные fakes живут в `@dsh-mywork/adapter-sdk`; сам SDK не
импортирует DSH и ничего не знает о конкретных интеграциях.
