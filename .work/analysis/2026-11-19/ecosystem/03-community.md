# 03 — Публичный экосистемный ландшафт: аналоги, маркетплейсы, сигналы

**Статус:** провизорная версия W3 **объединена с `sub-03-community.md` (Lead-субагент)**. `[C]` в §2–§4 — проверено W3 лично (каталог/GitHub API/локальные файлы) либо помечено как проверенное субагентом и не противоречит моим проверкам; внутренности аналогов остаются `[P]` (README/каталог, без аудита кода). Данные на 2026-11-19; stars/downloads дрейфуют. Внешние источники — untrusted.

## 1. Метод и охват (объединённый)

| Источник | Что получено | Доказательство |
|---|---|---|
| npm registry search | `text=dsh-plugin|deepseek-harness|dsh-&size=250` → 703 уникальных релевантных пакета [R] (мой первичный прогон `text=dsh-` дал 32 624 «совпадения» до фильтра — подстрочный шум) | https://registry.npmjs.org/-/v1/search?text=dsh-&size=250 |
| Каталог `awesome-dsh-plugin.com/plugins.json` | **11 949 записей, 23 категории**, `updated=2026-11-18`, ~16.85 МБ; де-факто реестр сообщества | https://awesome-dsh-plugin.com/plugins.json; source `github.com/awesome-dsh-plugin/awesome-dsh-plugin` [C] |
| GitHub REST | stars/pushed_at 15 репозиториев; W3 перепроверил 8 ключевых | https://api.github.com/repos/<owner>/<repo> [C] |
| Локально | `dshmarket` 1.66.8 (read-only), официальный гайд plugin-market, checkout 0.2.2 | `...\node_modules\dshmarket\`; `TAG:packages/experimental/plugin-market-bundle/README.md` [C] |

## 2. Топ-5 ближайших аналогов (из sub-03; существование/stars перепроверены W3 через GitHub API 2026-11-19)

| # | Аналог | URL | Сигнал | Что делает | Пересечение | Отличие MyWork | Что брать |
|---|---|---|---|---|---|---|---|
| 1 | **tt-wang/dsh-agent-swarm** | https://github.com/tt-wang/dsh-agent-swarm | ★1, pushed 2026-10-25 [C] | Mission → граф задач → воркеры в своих worktree/песочницах → **приёмка только не-автором** → owner-петля решений; потолки бюджета | graph, worker, independent review, human decisions | MyWork: Beads как system of record, детерминированный планировщик, отдельный integrator, six-lane board | «потолки не сбрасываются при resume», bracket-коды + next step [P] |
| 2 | **Jarad-z/dsh-goalmesh** | https://github.com/Jarad-z/dsh-goalmesh | ★4, pushed 2026-08-30 [C] | Один tool `goal_mesh`: декларативный DAG, границы параллелизма, **attempt-fenced child-scoped leases**, типизированные результаты, replay, Web task tree | task graph, attempts+lease, evidence | MyWork: durable Beads/SQLite ledger, отдельные scheduler+integrator, мультисессионность | `failure_mode`/`dependency_failure` политики, attempt-fenced leases [G] — **ближайшая семантика** |
| 3 | **miuzel/dsh-graph** | https://github.com/miuzel/dsh-graph | ★26, pushed 2026-11-14; 2 916 dl/mo [C] | Цели/критерии/контекст-карточки/**attempt** на двуxдорожечном канбане; данные файлами + event-stream `.dsh-graph`; `graph_*` tools | goal lifecycle, attempts, board, event log | MyWork: lease-гард от двойного исполнения, review/integrator, аудит | attempt как first-class, контекст-карточки, портируемый event log [G] |
| 4 | **shengsheng90/DSH-taskboard** | https://github.com/shengsheng90/DSH-taskboard | ★328 [C] | Локальный SQLite taskboard: projects/tasks/comments/relations/attachments, `backlog→todo→in_progress→in_review→done`; `taskboard_*` tools **могут только submit в in_review** | SQLite-хранилище, board, review-gate, CLI | MyWork: граф зависимостей + планировщик, attempts/lease, независимый ревьюер, аудит | tool-side граница «worker ≠ reviewer», headless JSON CLI [G] |
| 5 | **hunmer/dsh-team-control** | https://github.com/hunmer/dsh-team-control | ★34, pushed 2026-11-18; 3 651 dl/mo [C] | Control plane команды: лимит участников, per-member model routing, **DAG auto-dispatch при завершении зависимостей**, broker fs/exec/net/env, SSE-панель | scheduler/dispatch, DAG, permissions, live UI | MyWork: durable-граф и попытки вместо in-memory DAG одной сессии | permission-broker по 4 доменам на участника [G] |

Прочие релевантные (sub-03): `PerryLink/dsh-auto-review` ★254, `MichaelShii/dsh-plugin-teamflow` ★23 (triage→PRD→design→QA→acceptance, «防假交付»), `dsh-beads-panel`/`dsh-beads-viewer` (3 записи про Beads), `cloader/dsh-taskboard` 8 253 dl/mo, `dsh-super-kanban` 4 224 dl/mo, `@dsh-suite/plugin-team-board` 1 040 dl/mo, `@mebular/dsh-plugin` task-graph+memory. [R]/[C]

## 3. Лидеры адопции (конкуренты за внимание, не за подсистему)

- **`@linxin666/dsh-client-ui-task-board` family** — 123 461 dl в каталоге / 127 250 dl/mo по sub-03; 10 494★ репо (W3) / 10 512★ (sub-03). UI+cron+real sessions, без attempts/lease/review-ролей. [C] (расхождение — снапшоты разных дней/источников)
- **`@nanmicoder/dsh-agent-teams`** — 3 003★, 61 173 dl (каталог) / 3 022★, 63 227 dl/mo (sub-03). Лидер multi-agent, без графа-системы-записи и приёмки. [C]
- Прочие: `dsh-auto-review` 253–254★/6 877–7 050 dl/mo; `dsh-super-kanban` 126★/3 535–4 224 dl/mo; `cloader/dsh-taskboard` 89★/8 253 dl/mo. [C]/[R]

**Вывод [G]:** «борд» и «multi-agent team» — насыщенные ниши с лидерами; «приёмка/независимая проверка» заметно тоньше (§4). Соревноваться в UI/чатах бессмысленно, в доказательном исполнении — да.

## 4. Маркетплейсы и насыщенность ниши

- **Официального рынка-сервиса нет**: специфицирован только *формат индекса* (format 1; `plugins[].versions[].source` = npm / git+commit; `engines.dsh`; сортировки; лимит 128 МиБ), включается experimental-бандлом **Custom plugin indexes** → Discover + read-only tool `plugin_market`. «DSH ships no index source» / «checks the format but not those claims» — [C] по официальному гайду; локально подтверждено `TAG:packages/experimental/plugin-market-bundle/README.md` («There is no official index»). [C]
- **Генератор индекса** `apps/plugin-market-generator` есть в дереве 0.2.2 (`[C]` по `TAG:apps/plugin-market-generator/README.md`); sub-03 не нашёл его в старом live-чекауте — там `apps/`: cli/desktop/desktop-host/web, что нормально для 0.2.0-rc.2. [C]
- **Де-факто реестр — awesome-dsh-plugin**: 11 949 плагинов, 23 категории, updated 2026-11-18; тот же список как format-1 индекс через jsDelivr/зеркала; репозиторий 25 096★. [C]
- **`dshmarket`** 1.66.8: читает `plugins.json` живьём, ставит только из curated-реестра, `DSHM_REGISTRY_URL` для зеркала; путь в de-facto каталог — PR в awesome-dsh-plugin. [C]
- **Категории каталога [C]** (W3 пересчитал независимо, совпало с sub-03): ui 2397, tools 1677, session 928, **workflow 724**, dev 664, usage 647, model 602, memory 510, theme 429, skill 429, notify 401, fun 387, remote 340, security 305, browser 231, docs 228, vision 212, git 205, voice 167, market 148, identity 141, agi 89, wsl 88.
- **Насыщенность [C]/[G]** (независимый пересчёт по описаниям; regex отличается от sub-03 → числа методозависимы): kanban/task-board ≈60 (sub-03: 66), swarm/multi-agent/orchestrator =127 (совпало), subagent ≈402 (432), Beads = **3** (совпало), acceptance/independent verification 20 (sub-03) vs 76 (широкий regex) — порядок: единицы десятков.
- **Расхождение цифр:** README `dshmarket` «4200+», живой каталог 11 949; заявления dsh-plugin.org «6000+/23000+» не воспроизводимы публичным API `[P]`.

## 5. Что это значит для MyWork (обновлено после sub-03)

- **Не продавать «ещё один канбан»**: 60–66 досок, 127 оркестраторов, 402–432 subagent-плагина против единиц десятков про приёмку и **3 про Beads**. Свободен слой **durable-исполнения с аудитом**; позиционирование — «execution engine для multi-agent с доказуемой приёмкой», доска — поверхность. Категория каталога: `workflow` (724), не `ui`. [C]/[G]
- **Скорректированное дифференцирование:** публичная семантика attempts+lease **уже существует** — GoalMesh (`attempt-fenced child-scoped leases`), dsh-graph (`attempt` first-class), agent-swarm (приёмка не-автором) — но это прототипы (★1–34) без durable system-of-record и адопции. Уникальность MyWork **сужается** до: Beads как system of record + детерминированный scheduler + отдельный integrator + evidence/audit + durable human decisions + six-lane board; «attempts/review сами по себе» — не уникальны. [C]/[G]
- **Borrow (уточнено):** attempt-fenced leases и `failure_mode`/`collect_all|fail_fast|quorum` (GoalMesh); non-resettable ceilings + bracket-коды с next step (agent-swarm); submit-only tool-граница worker↔reviewer (DSH-taskboard); headless JSON CLI; permission-broker 4 доменов на участника (team-control); контекст-карточки и портируемый event log (dsh-graph); non-author acceptance flow (agent-swarm). [G]
- **Дистрибуция:** de-facto путь — PR в awesome-dsh-plugin (dshmarket ставит только оттуда) + собственный format-1 индекс официальным генератором. Отдельная задача. [C]

## 6. Сверка с sub-03: что исправлено в провизорной версии

1. **Исправлено:** тезис «ниша durable attempts+review+audit публично не занята» — **слишком сильный**. Правильно: семантика частично занята прототипами (GoalMesh, dsh-graph, agent-swarm, team-control), но нет продукта с адопцией, durable system-of-record и аудитом. [C]/[G]
2. **Добавлено:** top-5 ближайших аналогов по коду/README (таблица §2) вместо прежнего списка из каталога. [C] существование/stars, [P] внутренности.
3. **Подтверждено:** насыщенность ниши (60–66 досок, 127 оркестраторов, 3 Beads), лидеры адопции linxin/nanmicoder, отсутствие официального рынка (только format-1 index). [C]
4. **Осталось [P]:** лицензии аналогов, наличие реального lease-fencing в их коде, код `dsh-auto-review`, содержимое generator в live-чекауте (в 0.2.2-дереве есть).

## 7. Неопределённости

- Внутренности аналогов (GoalMesh/agent-swarm/team-control) известны по README/каталогу — «есть lease-fencing/бюджеты» не проверено кодом `[P]`.
- Цифры stars/downloads — разные снапшоты (каталог vs GitHub API vs npm), расходятся на 1–4%; использовать только порядки `[H]`.
- Часть аналогов не проиндексирована в awesome-каталоге (agent-swarm, goalmesh найдены вне его), поэтому «покрытие ниши» по каталогу занижено `[H]`.
