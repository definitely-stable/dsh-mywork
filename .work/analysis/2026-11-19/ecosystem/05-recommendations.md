# 05 — Рекомендации: ADOPT / BORROW / KEEP-OWN / RETIRE

Сводка на основе `02-official-capabilities.md`, `03-community.md`, `04-ui-patterns.md` и `01-installed-plugins.md`; **объединено с Lead-субагентами `sub-01`/`sub-03`/`sub-04`** (B11–B19 добавлены после интеграции; проверенные факты помечены `[C]`). Уровни: [C] подтверждено, [R] README/каталог, [G] вывод, [H] гипотеза. Размер: S (<1 дня), M (1–5 дней), L (>1 недели) для одного инженера.

## A. ADOPT — использовать платформу/экосистему вместо своей реализации

| # | Что | Куда в MyWork | Почему | Риск | Размер |
|---|---|---|---|---|---|
| A1 | `ctx.subagents` seam + официальные continuable-провайдеры (`spawn`/`fork`) | worker/execution: запуск и продолжение сессий воркеров через seam, не через собственный lifecycle | платформа даёт admission/cancel/ownership/cold-restore; ledger уже доказывает adopted `inspect`/`resolveAgent` | средний: уже частично adopted; проверить, что весь worker-путь идёт через seam | M |
| A2 | `ctx.sessionQuery` (+ `@deepseek-ai/dsh-session-query-sqlite`) | чтение истории сессий для evidence/transcripts/ревью | заменяет самописные чтения session log; typed errors | низкий | S |
| A3 | Typert Remote / официальный client↔host транспорт | API v1 MyWork web↔controller там, где не нужен собственный fence | 0.2.2-путь для client API, меньше самописной обвязки | средний: собственный auth-fence (401/403) должен сохраниться; миграция — по W1-отчёту | M |
| A4 | `present`/deliverables + official client slots/seats | выдача артефактов человеку; панели `sidebar.panellist`/`main`, settings-card seat | уже используется slots; `present` — стандартный UX выдачи файлов | низкий: не заменять evidence store | S |
| A5 | `@deepseek-ai/dsh-official-bundles` (RETIRED/OPTIONAL списки) + **собственный preflight** | preflight/upgrade-скрипты, проверка профиля | единственный источник истины о retired/optional бандлах; старый app-boot молча skip'ает несовместимые бандлы, поэтому preflight MyWork обязан проверять peer-диапазон с верхней границей сам | низкий | S |
| A6 | Официальный plugin-market формат `index.json` (`apps/plugin-market-generator`) | дистрибуция MyWork через Discover/кастомные индексы | официальный канал, без своего маркетплейса | низкий | S |
| A7 | `ctx.schedule` для пользовательских напоминаний/триггеров | напоминания о решениях, таймеры (если появятся), не рабочий scheduler | host-wide durable доставка | низкий: не смешивать с планировщиком работ | S |
| A8 | Official Agent Teams (`ctx.agentTeams` + `ui-agent-team`) как режим «team run» | opt-in тип запуска, где MyWork-задача исполняется командой субагентов | не строить свой roster/mailbox/team-board; projection/UI уже есть | средний: mapping задачи→Team; нет attempts/lease/durable | M |
| A9 | Auto Review как опциональный дополнительный permission-gate | gate перед деструктивными вызовами worker-инструментов | fail-closed семантика, typed коды | средний: это НЕ независимое ревью; включать только поверх | S |

## B. BORROW — перенять паттерн, не зависимость

| # | Откуда | Что перенять | Куда | Размер |
|---|---|---|---|---|
| B1 | linxin task-board 0.4.x [R] | host-authoritative revisioned snapshot + идемпотентные actions; SSE revision+cursor; bounded execution history | API v1 board/feed/actions: оформить контракт и тест | S |
| B2 | linxin task-board [R] | permission-confirmation gate: effective permission выше default → human confirm; у агента нет tool подтверждения | human decisions: durable confirm как отдельный тип решения | S |
| B3 | linxin task-board [R] | freeze/handover-снимок (goal/progress/next + provenance) для продолжения/передачи работы | context fabric: снимок для retry/передачи попытки | M |
| B4 | official agent-team [C] | `expectedRevision` CAS + типизированные ошибки; `blockedBy` DAG; advisory `writeScopes`; пара `ownerId`+`ownerName` | contracts/execution: сверить с текущими типами и ошибками | S |
| B5 | dsh-team-conductor [R] | vocabulary review-gate: definition of done, submitted→awaiting-review, availability idle/awaiting-review/failed | review/human decisions: термины и состояния UI/API | S |
| B6 | DSH-taskboard [R] | «агент может только submit в in_review» как жёсткое ограничение инструментов | worker tools: усилить отсутствие у воркера права закрыть задачу | S |
| B7 | dsh-super-kanban [R] | acceptance criteria + deliverables как поля задачи | contracts/planner: поля карточки | S |
| B8 | dsh-research-report / dsh-gungnir [R] | content-addressed evidence ledger, sealed manifest hash, verdict по каждой claim; проверка завершения по exit-code+артефактам | evidence/gate-runner: запечатывание артефактов и вердиктов | M |
| B9 | dsh-approval-gate [R] | fail-safe risk-tier: сначала классификация риска, опасное → человеку | human decisions: риск-уровень в decision payload | S |
| B10 | linxin/web-all + dsh-better-sidebar [R] | дистрибуция одним агрегатором + отдельными пакетами; регистрация UI-таблиц/панелей через публичные сервисы | упаковка MyWork (controller/web + optional integrations) | S |
| B11 | linxin web-all (sub-01) [R] | per-row **fault-isolating shell**: падение панели не откатывает транзакционную группу строк; degraded-route статуса | mywork-web: изоляция панели от остальных rows, degraded-состояние вместо падения boot | S |
| B12 | dshmarket (sub-01) [R] | guard «install/update-blocked while agents are running» — не менять композицию под работающими агентами | controller/lease: запрет установки/апгрейда при активных attempts (аналог lease) | S |
| B13 | misakanet/catppuccin (sub-01) [R] | advisory-карта `dsh.compatibility.dshReleases` + `dshOperations` — публично заявить покрытие версий; НО гейт её не читает → обязателен peer с верхней границей | package manifests + preflight (A5) | S |
| B14 | `Jarad-z/dsh-goalmesh` (sub-03) [P] | **attempt-fenced child-scoped leases**, типизированные результаты зависимостей, `failure_mode`/`dependency_failure` (fail/skip/partial), `collect_all/fail_fast/quorum`, replay из durable event log | execution/lease: публичный контракт политик отказа и fenced-lease как усиление уже своей модели | M |
| B15 | `tt-wang/dsh-agent-swarm` (sub-03) [P] | **non-resettable ceilings** (бюджет не сбрасывается при resume), стабильные bracket-коды ошибок с исполнимым next step, приёмка только не-автором | evidence/gate-runner + review: потолки и коды ошибок как контракт | S |
| B16 | `hunmer/dsh-team-control` (sub-03) [P] | **permission-broker по 4 доменам (fs/exec/net/env) на участника**, DAG auto-dispatch при завершении зависимостей | worker/scheduler: явные права по доменам на attempt/сессию | M |
| B17 | `miuzel/dsh-graph` (sub-03) [P] | **контекст-карточки** на цель, portable файловый event log `.dsh-graph` как аудит; attempt как first-class | evidence/context fabric: портируемый лог и карточки контекста | M |
| B18 | sub-04 (код linxin 0.4.4) [C] | **apply-guard** против двойного применения клиента; `data-dsh-panel-entry`/`data-dsh-part` семантические атрибуты для скинов/E2E; карта host-error→текст+retry и degraded-маршрут; «назад в чат» через `layout.selectPanel(null)`; архив как toggle-view; хук `data-dsh-center-view-back` | mywork-web: устойчивость монтирования, skin/E2E-интеграция, диагностика отказа Host | S–M |
| B19 | sub-03 (рынок) [C] | дистрибуция: **PR в awesome-dsh-plugin** (dshmarket ставит только из curated-реестра) + собственный **format-1 `index.json`** официальным генератором; позиционирование в категории `workflow`, не `ui` | distribution/positioning | S |

## C. KEEP-OWN — уникальные подсистемы, сохранять и развивать

| # | Подсистема | Почему не отдать платформе/конкурентам | Риск дублирования | Размер поддержки |
|---|---|---|---|---|
| C1 | Beads-backed durable task graph + adapter SDK | официальный Team — task board в session log одного дерева; Beads/SQLite — проектная долговечность, миграции, outbox | средний (official agent-team; DSH-taskboard/SQLite) | L |
| C2 | SQLite storage (versioned schema, WAL, mutation+outbox, inbox dedup) | платформа не даёт схемы/транзакций для домена MyWork | — | L |
| C3 | Planner / Task Setter (validated mutations, staged activation, blocker gate) | у платформы только ad-hoc plan mode/todo | низкий | M |
| C4 | Attempts + lease + fences + claim saga | аналога нет (ralph лишь fresh-agent retry) | низкий | L |
| C5 | Independent review + integrator | auto-review — permission gate, не ревью попыток; конкуренты — только статусы | средний (dsh-code-review/answer-reviewer) | L |
| C6 | Human decisions (durable inbox, idempotent answers) + confirmation gates | user-questions/plan approval не durable-объекты | средний (approval-gate/notifier) | M |
| C7 | Evidence/audit (§32/§34) + gate-runner exact-head verdicts | `present` и session logs недостаточны | средний (research-report) | L |
| C8 | 6-lane/9-zone board + inspector | официальный ui-agent-team — компактная панель, не kanban-борд | высокий (linxin ~123k dl) | M |
| C9 | Controller lease/epoch, кросс-процессная координация | Team явно не координирует процессы | низкий | M |
| C10 | memory-native providers | официального memory-сервиса в 0.2.2 нет | средний (dsh-context/engram/engramory) | M |

## D. RETIRE — прекратить/убрать/передать платформе

| # | Что | Действие | Обоснование | Риск | Размер |
|---|---|---|---|---|---|
| D1 | `@deepseek-ai/dsh-experimental-agent-team-profile` и `...-schedule-bundle` в live/staging `dsh.profile.bundles` | убрать из профиля при cutover (app-boot всё равно вычистит: RETIRED_BUNDLES) | retired в 0.2.2; Agent Teams и Schedule приходят из base/web-app | низкий; не трогать сейчас (live 0.2.0-rc.2) | S |
| D2 | Собственный roster/mailbox/teammate-creation, если он есть в MyWork (проверить в W2) | заменить официальными `ctx.subagents`/`ctx.agentTeams`; не дублировать | платформа даёт messaging, discovery, interruption, cold restore | средний (условный) | M |
| D3 | Самописная обвязка client↔host/auth, которую покрывает official remote-access/Typert | выпилить дубли, оставив проверенный fence | меньше кода и расхождений с 0.2.2 | средний | M |
| D4 | Дублирующие UI-поверхности прогресса (todo/goal-подобные), если появятся поверх официальных | не добавлять свои chrome; использовать официальные ui-goal/todo, а MyWork-состояния показывать в своей панели | избежать двух источников истины | низкий | S |
| D5 | Любая зависимость MyWork от внутренних API linxin 0.4.x | pin версии, только UX-референс | 0.4.4→0.4.12→0.4.19 за ~2 недели, семейство дробится | средний | S |
| D6 | Выбор одного remote-пути (remote-web-ui vs lanmode) и одного маркетплейса (dshmarket vs dsh-plugin) | зафиксировать в политике профиля, не ставить оба | конкурирующие плагины дублируют функции/порт-конфликты | низкий | S |

## E. Чего избегать (fragile/abandoned)

- **linxin 0.4.x как зависимость**: быстрый churn, meta-bundle из 18 пакетов, bundled cloudflared, запись bind-блока в профиль, CSS-хаки mobile — только UX-референс. [C]/[G]
- **GitHub-only установки** (часть каталога, `dsh-plugin`, `dsh-opencode-go-usage` live ставился с GitHub): supply-chain риск; предпочитать npm с integrity. [R]
- **HTTP-маршруты без access-check** (публично помечено у super-kanban и др.) — антипаттерн; MyWork 401/403 сохранять как инвариант. [R]
- **Конкурирующие memory-плагины** (engram/engramory/noema/opencontext/dsh-context) — не встраивать в ядро; при желании — memory-provider port (adapter-sdk уже есть). [G]
- **Дублирование планировщика с schedule/dsh-automation/super-kanban** — рабочий scheduler MyWork детерминированный и с lease; не превращать в user-facing cron-фичу. [G]
- **Замена MyWork-борда на linxin board** — потеря review-lane/attempt-модели; допустим только как UX-донор. [G]

## F. Differentiation statement

MyWork стоит держать отдельным продуктом, а не сливать с платформой/конкурентами, потому что он реализует **control plane доказательного исполнения**: durable Beads/SQLite task graph → planner с blocker-gate → детерминированный scheduler → attempts+lease+fences → worker через платформенный subagent seam → независимый reviewer → integrator → human decisions → evidence/audit и six-lane board. DSH 0.2.2 даёт координирующие примитивы (Agent Teams task DAG в session log, subagent seam, goal/schedule), но **не даёт экономики попыток, независимого вердикта и аудита**; публичные аналоги (linxin board 123–127k dl/mo, DSH-taskboard ★328, super-kanban, dsh-team-conductor, dsh-suite/plugin-team-board, nanmicoder agent-teams 61–63k dl/mo) останавливаются на board/coordination/scheduling. **Уточнение после sub-03:** семантика attempts+lease+приёмки уже встречается в прототипах (GoalMesh ★4, dsh-graph ★26, agent-swarm ★1, team-control ★34), но нет продукта с адопцией, durable system-of-record и аудитом; уникальность MyWork — Beads + детерминированный scheduler + integrator + evidence/audit + human decisions, а не «attempts/review как таковые». [C]/[G]

Главные зоны риска дублирования maintenance: (1) board UI против official `ui-agent-team` и linxin — держать только свои lanes/inspector, не строить shell; (2) task graph/messaging против official Agent Teams — не реализовывать roster/mailbox; (3) review против auto-review и turn-level reviewer-плагинов — позиционировать как attempt-verdict pipeline; (4) memory/context против dsh-context/engram — держать как служебный слой/порт; (5) scheduler против schedule/dsh-automation — без user-facing cron-фич; (6) distribution — через официальный plugin-market, не свой маркетплейс.

## G. Открытые вопросы

1. Есть ли в MyWork собственные roster/mailbox/teammate-создание, которые можно ретирировать (D2)? — нужен ответ W2 (implementation audit).
2. Перешли ли client slots/seats и Typert в 0.2.2 без изменения имён (A3/B-риск)? — нужен ответ W1 (platform delta).
3. Нужен ли MyWork режим «team run» через official Agent Teams (A8) как продуктовая фича или это scope creep? — решение Lead/владельца.
4. Готов ли владелец публиковать MyWork через официальный plugin-market/каталоги (A6) и под какой лицензией/именем? — решение владельца.
5. Стоит ли формализовать memory-provider adapter к dsh-context/engram вместо развития memory-native? — решение после W2 (текущее состояние memory-native).
