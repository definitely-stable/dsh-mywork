# W3 REPORT — Экосистема вокруг MyWork: аналоги, официальные возможности, adoption matrix

**Задача:** `task-3` (W3). **Дата:** 2026-11-19. **Владелец:** ecosystem-scout.
**Срезы:** [01-installed-plugins.md](01-installed-plugins.md) · [02-official-capabilities.md](02-official-capabilities.md) · [03-community.md](03-community.md) · [04-ui-patterns.md](04-ui-patterns.md) · [05-recommendations.md](05-recommendations.md) · [INDEX.md](INDEX.md)
**Метод:** git object access к tag `analysis-dsh-v0.2.2-rc.5` checkout `C:\Reposit\deepseek-harness\deepseek-harness` (read-only; в тексте сокращение `TAG:` = этот tag); чтение live-профиля и node_modules (READ-ONLY, без установок); npm registry API; каталог `awesome-dsh-plugin.com/plugins.json` (11 949 записей, updated 2026-11-18); GitHub API; локальные README/исходники. Внешние данные — untrusted. Уровни: [C] подтверждено файлом/HTTP, [R] README/каталог, [G] вывод, [H] гипотеза.

---

## 1. Ответ на главный вопрос: что является аналогом, а что дополнением

**Аналоги (перекрытие высокое):**
- **Официальный Agent Teams DSH 0.2.2** — durable shared task DAG для дерева субагентов: CAS-revision, `blockedBy`, `ownerId`/`ownerName`, advisory `writeScopes`, `maxTasks=256`, состояние в Lead Session log + projection. Перекрывается с task graph/board/ownership, но **не даёт** attempts/lease, планировщика, независимого ревью, интеграции, evidence/audit и не координирует процессы/каталоги. **KEEP-OWN** ядра, **BORROW** модель CAS/ошибок, **CONSUME** как режим «team run» [C] (`TAG:packages/team/agent-team/README.md`, `TAG:docs/subsystems/agent-team.md`).
- **linxin task-board family** (`@linxin666/dsh-client-ui-task-board` 0.4.4 live → staged 0.4.12 → npm 0.4.19; dl≈123 461, repo 10.5k★) — ближайший UI/execution-аналог: kanban, реальные DSH-сессии, cron, ledger JSON, freeze/handover, subtasks. **KEEP-OWN** борда и политики; **BORROW** permission-confirm gate, freeze/handover, bounded history [C]/[R].
- **DSH-taskboard** (shengsheng90, ★328, SQLite, `backlog→todo→in_progress→in_review→done`, агент может только submit в in_review) — ближайший архитектурный аналог: SQLite + review-колонка + ограниченные права агента. Валидирует модель MyWork, но без attempts/reviewer/audit [R].
- **dsh-team-conductor**, **@nanmicoder/dsh-agent-teams** (★3 003, dl≈61 173), **dsh-super-kanban**, **@dsh-suite/plugin-team-board**, **dsh-workflow** — координация/борды/оркестрация без durable-попыток и вердиктов [R].
- **Ближайшие по семантике исполнения (delta sub-03, проверено W3):** `Jarad-z/dsh-goalmesh` (★4; attempt-fenced child-scoped leases, декларативный DAG, replay), `tt-wang/dsh-agent-swarm` (★1; граф→worktree-воркеры→приёмка не-автором), `miuzel/dsh-graph` (★26; attempt first-class, event-stream `.dsh-graph`), `hunmer/dsh-team-control` (★34; DAG auto-dispatch, permission-broker fs/exec/net/env). Это прототипы без адопции/durable system-of-record — **семантика attempts+review частично занята**, продукт с аудитом — нет. [C]/[P]

**Дополнения (перекрытие низкое/служебное):** `dsh-context` (context dashboard), `dsh-client-auto-continue` (сетевые обрывы), `dsh-plugin`/`dshmarket` (каналы дистрибуции), `remote-web-ui`/`lanmode` (remote-доступ), `catppuccin`, `dsh-locale-ru`/`dsh-rus`, `dsh-opencode-session`/`-go-usage`, `@liustack/modsearch`, `misakanet` (failure lessons). [R]/[C]

**Платформа 0.2.2 как замена отдельным кускам MyWork:** official `goal`/`plan-mode`/`todo`/`workflow`/`schedule`/`deliverables`/`session-query`/`typert`/`plugin-market`/`forge`/`inspector` покрывают мелкие примитивы, но не pipeline MyWork. Ключевая находка: **официального memory-пакета в 0.2.2 нет** (`git ls-tree` — только тестовые фикстуры) → memory-native MyWork остаётся незаменимым, но конкурирует с плотной сторонней нишей (engram/engramory/noema/dsh-context). [C]/[G]

---

## 2. ADOPT / BORROW / KEEP-OWN / RETIRE (сводно; детали и размеры — в [05-recommendations.md](05-recommendations.md))

| Категория | Пункты | Rationale | Effort |
|---|---|---|---|
| **ADOPT** (взять платформу вместо своего) | `ctx.subagents` (A1, M); `ctx.sessionQuery` (A2, S); Typert Remote для client↔host (A3, M); `present`/deliverables + slots (A4, S); `official-bundles` в preflight (A5, S); plugin-market `index.json` для дистрибуции (A6, S); `ctx.schedule` для пользовательских напоминаний (A7, S); official Agent Teams как opt-in «team run» (A8, M); Auto Review как доп. permission-gate (A9, S) | Платформа даёт seam/lifecycle/typed-ошибки; не дублировать транспорт, subagent-lifecycle, публикацию | S–M |
| **BORROW** (паттерны) | linxin: revisioned snapshot/идемпотентность (B1), permission-confirm (B2), freeze/handover (B3); Team: CAS+типизированные ошибки+writeScopes (B4); team-conductor vocabulary ревью (B5); DSH-taskboard «submit-only» (B6); super-kanban acceptance criteria/deliverables (B7); research-report/sealed evidence+gates (B8); approval-gate risk-tier (B9); web-all агрегатор+namespaced rows (B10) | Дешёвое усиление контрактов и UX без зависимости от чужих пакетов | S–M |
| **KEEP-OWN** (уникальное) | Beads task graph+adapter SDK (C1); SQLite storage (C2); planner/blocker-gate (C3); attempts+lease+fences (C4); independent review+integrator (C5); human decisions (C6); evidence/audit+gate-runner (C7); 6-lane/9-zone board+inspector (C8); controller lease (C9); memory-native (C10) | Нет ни официального, ни публичного аналога полного pipeline; это и есть продукт | M–L (поддержка) |
| **RETIRE** (прекратить/убрать) | retired-бандлы профиля `agent-team-profile`/`schedule-bundle` (D1, S); собственные roster/mailbox/teammate-creation, если есть (D2, M, условно); самописная client↔host/auth-обвязка, покрытая платформой (D3, M, условно); дублирующие UI-поверхности прогресса (D4, S); зависимость от внутренних API linxin 0.4.x (D5, S); выбор одного remote-пути и одного маркетплейса (D6, S) | Платформа/экосистема уже это делает; риск дублирования maintenance | S–M |

**Проверенные load-bearing факты (лично, ≥5):**
1. `RETIRED_BUNDLES` в 0.2.2 содержат **и** `@deepseek-ai/dsh-experimental-agent-team-profile`, **и** `@deepseek-ai/dsh-experimental-schedule-bundle`, и оба присутствуют в live `dsh.profile.bundles` → app-boot вычистит их при загрузке 0.2.2 профиля. [C] (`TAG:packages/util/official-bundles/src/bundles.ts`; `C:\Users\Dmitry\.dsh\profiles\web\package.json`)
2. Official Agent Teams: CAS-revision, `blockedBy` DAG, advisory `writeScopes`, `maxTasks=256`, `sessionPersistence` обязателен, «Members share one checkout», нет кросс-процессной координации/изоляции workdir/авто-снятия owner. [C] (`TAG:packages/team/agent-team/README.md`)
3. Auto Review — это **per-tool-call authorization gate** перед исполнением, не ревью результатов/попыток; коды `AUTO_REVIEW_DENIED/FAILED`. [C] (`TAG:packages/experimental/auto-review/README.md`, `src/index.ts:1-11`)
4. linxin task-board: 5 статусов `backlog/todo/running/done/failed` + archive; ручные переходы только `backlog/todo`; slots `sidebar.panellist` + keyed `main`. [C] (`...\dsh-client-ui-task-board\src\core\tasks.ts:11,420`; `src/client/native-panel.tsx:5-15,100-106`)
5. MyWork board: 6 видимых lane (`queue/ready/active/review/error/done`) и 16 состояний/9 зон; UI не перевыводит state machine. [C] (`H:\Repo\DSH-MyWork\packages\web\src\client\board\lanes.ts:27-63`; `board\moves.ts:1-18`)
6. Рынок: 11 949 записей каталога (updated 2026-11-18), 32 624 npm-совпадения; `@linxin666` family latest 0.4.19 (2026-11-16), repo 10 512★; `dsh-market` 12 868★, официальный harness 283 591★. [C] (awesome-dsh-plugin.com/plugins.json; registry.npmjs.org; api.github.com)
7. В 0.2.2 нет пакета memory; официальные context/compaction/spill — управление контекстом, не память. [C] (`git ls-tree -r analysis-dsh-v0.2.2-rc.5 | Select-String '/memory'`)
8. **Live-рантайм = 0.2.0-rc.2** (`@deepseek-ai/dsh-root`, `C:\Reposit\deepseek-harness\deepseek-harness\package.json`), а установленный `@dsh-mywork/controller` пинит `engines.dsh: 0.2.1-rc.5` и peer `@deepseek-ai/dsh: 0.2.1-rc.5` **точно**. Старый app-boot при несовместимости бандла **молча** отправляет его в `skippedBundles` (`rt\packages\boot\app-boot\src\profile.ts:655-690`), гейт читает только peer `@deepseek-ai/dsh*` с `includePrerelease` (`plugin-compatibility.ts`), `engines.dsh` не читается. [C] — следствие: «проходит preflight» ≠ «работает»; нужен peer с верхней границей + собственный preflight.
9. **linxin-семейство установлено, но неактивно**: mtime `C:\Users\Dmitry\.dsh\task-board\ledger-v2.json` = 2026-10-17 и `dsh-usage\provider-snapshots.json` = 2026-10-17, при MyWork state = 2026-11-07 и `opencode-session.log` = 2026-11-19; активный стек профиля — 15 бандлов без linxin/remote/lanmode/catppuccin (см. [01-installed-plugins.md](01-installed-plugins.md) §0, §4; сверено с Lead-субагентом `sub-01`). [C]
10. **Рынок/ниша (delta sub-03, проверено W3):** официального plugin-маркета-сервиса нет — только формат индекса (format 1) и генератор `index.json`; де-факто реестр `awesome-dsh-plugin.com` = 11 949 плагинов / 23 категории (ui 2397, workflow 724, memory 510, agi 89…); насыщенность: kanban/task-board ≈60–66, оркестраторы 127, acceptance/independent verification 20, **Beads 3** → свободен слой durable-исполнения с аудитом, категория `workflow`, не `ui`. [C]/[G]
11. **UI (delta sub-04, код-якоря проверены):** linxin 0.4.4 = 5 статусов + жёсткие `dsh.client.inject` (8) / `inject` (10), `<div role=dialog>` без focus-trap, 2-колоночный DnD; MyWork = `inject=['slots','locale']`, 6 lanes/16 состояний, `<dialog>`, `aria-keyshortcuts`, автомат `reconnecting`; staged 0.4.12 существует (staging-home), live 0.4.4, latest 0.4.19. [C]

---

## 3. Differentiation statement: почему MyWork стоит держать отдельно

MyWork — **control plane доказательного исполнения**, а не «ещё один борд» и не «ещё один планировщик»: durable Beads/SQLite task graph → planner с blocker-gate → детерминированный scheduler → attempts+lease+fences → worker через официальный subagent seam → независимый reviewer → integrator → durable human decisions → evidence/audit и six-lane board. После delta sub-03 формулировка **уточнена**: семантика attempts+lease и приёмки уже встречается в прототипах (GoalMesh, dsh-graph, agent-swarm, team-control), но **продукта с адопцией, durable system-of-record и аудитом нет**; лидеры адопции (linxin board 123–127k dl/mo, nanmicoder 61–63k dl/mo) — UI/team-координация без attempts/review/audit. Уникальность MyWork сужается до: Beads как system of record + детерминированный scheduler + отдельный integrator + evidence/audit + durable human decisions + six-lane board. [C]/[G]

MyWork стоит держать отдельным продуктом, пока: (1) Beads/SQLite-долговечность и controller lease не появятся в платформе; (2) ценность — доказательность и воспроизводимость, а не UI; (3) scope официального Team ограничен одним деревом субагентов и одной сессией-логом, а MyWork — проектный pipeline между сессиями/процессами. Дистрибуция может идти через официальный plugin-market, не требуя слияния с платформой.

## 4. Где MyWork рискует дублировать maintenance

| Зона | С кем дублируется | Мера |
|---|---|---|
| Board UI | official `ui-agent-team`, linxin task-board (dl≈123k) | держать свои lanes/inspector, не строить shell; использовать официальные seats; рассмотреть read-only отображение official team tasks [G] |
| Task graph/ownership | official `agent-team` | не реализовывать roster/mailbox/messaging; CAS-семантику сверить [C] |
| Review | auto-review, turn-level reviewer-плагины (answer-reviewer/quality-review), dsh-code-review | позиционировать как attempt-verdict pipeline, не per-turn/per-call review [R] |
| Memory/context | dsh-context, engram/engramory/noema/opencontext | memory-native как служебный слой; при желании — adapter к сторонним provider'ам (adapter-sdk уже есть) [G] |
| Scheduler | official schedule, dsh-automation (dl≈42k) | без user-facing cron-фич; только детерминированное планирование работ [R] |
| Evidence | dsh-research-report (sealed ledger) | домен разный, но запечатывание артефактов/verdict стоит перенять (B8) [R] |
| Distribution | linxin web-all, dshmarket/dsh-plugin | один plugin-market index.json, без своего маркетплейса [R] |

## 5. Что это значит для плана W4 (предложения)

1. **Целевая версия:** экосистема живёт на 0.2.2-rc.5/0.2.2-rc.1 (npm latest dsh 0.2.2-rc.1), поэтому план должен исходить из 0.2.2 и retired-bundles чистки (D1) — финальный выбор версии за W1/W4.
1a. **Compatibility policy:** live 0.2.0-rc.2 + точный пин MyWork 0.2.1-rc.5 + молчаливый skip несовместимых бандлов означает, что текущий «работающий» GUI не доказывает совместимость; для 0.2.2 нужен peer-диапазон с верхней границей и собственный preflight (A5), иначе деградация будет незаметной. Детали deployment-truth — W2.
2. **Scope-минимум:** A1/A2/A4/A5 + B1/B2/B4/B6 (малые, дешёвые, не меняют продуктовую модель) — включить в первый этап.
3. **Scope-средний:** A3 (Typert transport), A8 (team-run mode), D2/D3 (retire-условия) — только после W1/W2-фактов о slots/Typert/roster; иначе оставить как есть.
4. **Политика зависимостей:** pin linxin/remote-класс, один remote-путь, один маркетплейс, одна локализация; не тащить linxin-код в ядро.
5. **Дистрибуция:** подготовить официальный plugin-market `index.json` для MyWork (низкая стоимость, высокая видимость).
6. **Развилка продукта (owner decision):** нужен ли MyWork режим «team run» через official Agent Teams (A8) или это scope creep; и стоит ли публиковать MyWork в каталогах.
7. **Delta sub-03/sub-04 (интегрировано):** добавить в план B-пункты усиления attempts/lease (attempt-fenced leases, `failure_mode`/`dependency_failure`, non-resettable ceilings, bracket-коды ошибок с next step — из GoalMesh/agent-swarm), permission-broker по 4 доменам (team-control), контекст-карточки/event log (dsh-graph), submit-only граница worker↔reviewer (DSH-taskboard), а также UI-заимствования: apply-guard, `data-dsh-panel-entry`, карта host-error→retry/degraded, «назад в чат», хук `data-dsh-center-view-back`, `dsh.compatibility`-матрица. Дистрибуция: PR в awesome-dsh-plugin (dshmarket ставит только оттуда) + собственный format-1 `index.json`. Позиционирование — категория `workflow`, не `ui`. [C]/[P]

## 6. Неопределённости и что до-проверить

- [H] Активность linxin/remote/lanmode в запущенном GUI: **частично снято** — runtime-состояние показывает неактивность с 2026-10-17, но orphan-патч-строки и вопрос «почему MyWork state пишется на 0.2.0-rc.2 при точном пине» остаются за W2.
- [H] Изменения client API 0.2.2 (slots/seats, `dsh.client.inject`, client-модули) — проверяет W1; от них зависит A3/B-риски.
- [H] Есть ли в MyWork собственные roster/mailbox/teammate-creation для retire (D2) — проверяет W2.
- [H] Метрики каталога (stars/downloads) репозиторные/каталожные, не установки; выводы о «занятости ниши» — по описаниям каталога, не по коду всех 11 949 записей.
- [P] Контент `sub-03`/`sub-04`: **интегрирован** — 03/04 переписаны как объединённые версии; существование/звёзды аналогов, категории/числа каталога и UI-якоря проверены лично [C]; внутренности аналогов (реальный lease-fencing, лицензии) остаются [P].
- [C] Исправлена неточность sub-04: staged-версия linxin task-board 0.4.12 существует (staging-home), а не отсутствует.
