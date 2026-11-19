# Публичные аналоги MyWork в экосистеме DSH

Дата среза: **2026-11-19** (02:29–03:10 +05). Автор: sub-03 (community/ecosystem).

**Уровни достоверности:** `[C]` первоисточник (офиц. документация, package.json, живой API каталога) · `[R]` npm registry / registry API · `[G]` GitHub REST API / поиск · `[P]` правдоподобно, но не проверено кодом · `[H]` гипотеза/локальное наблюдение.

**Запросы и движки**
- npm: `registry.npmjs.org/-/v1/search?text=dsh-plugin|deepseek-harness|dsh-&size=250` → 703 уникальных пакета `[R]`.
- Каталог сообщества: `https://awesome-dsh-plugin.com/plugins.json` — **11 949 записей, 23 категории**, `updated=2026-11-18`, 16.85 МБ `[C]`.
- GitHub REST: `api.github.com/repos/*` для 15 репозиториев (stars, `pushed_at`) `[G]`.
- `web_search`/`web_fetch`: «deepseek harness plugin marketplace», «dsh plugin task graph», «plugin-market-generator» `[G]`.
- Локально: `dshmarket` 1.66.8 в профиле `web` (read-only) + официальный гайд plugin indexes `[C]`.
- Числа stars/downloads — снимок на 2026-11-19, дрейфуют ежедневно; «claimed-not-verified» помечено отдельно.

---

## 1. Релевантные пакеты и репозитории

| название | URL | версия / дата | что делает | пересечение с MyWork | дифференциатор | сигнал |
|---|---|---|---|---|---|---|
| **dsh-agent-swarm** (tt-wang) | https://github.com/tt-wang/dsh-agent-swarm | 0.1.x, push 2026-10-25 | Миссия → граф задач → воркеры в своих worktree/песочницах, **независимое ревью не-автором**, owner-петля решений, потолки бюджета | task graph, worker, independent review, human decisions, durable mission | бюджет/потолки никогда не сбрасываются при resume; bracket-коды ошибок + next step | 1★, MIT, в каталоге нет `[G]` |
| **dsh-goalmesh** (Jarad-z) | https://github.com/Jarad-z/dsh-goalmesh | v0.3, push 2026-08-30 | Один tool `goal_mesh`: декларативный DAG, границы параллелизма, **attempt-fenced child-scoped leases**, типизированные результаты, replay + Web task tree | task graph, attempts+lease, evidence, UI | `collect_all/fail_fast/quorum`, `dependency_failure: fail/skip/partial` | 4★, ретраи — planned `[G]` |
| **dsh-graph** (miuzel) | https://github.com/miuzel/dsh-graph | 0.24.1, push 2026-11-14 | Цели/критерии/контекст-карточки/**attempt** в двухдорожечном канбане; данные файлами + event-stream в `.dsh-graph`, `graph_*` tools | goal lifecycle, attempts, board, event log | attempt как первоклассная сущность; портируемое файловое хранилище | 26★, 2 916 dl/mo `[G][R]` |
| **DSH-taskboard** (shengsheng90) | https://github.com/shengsheng90/DSH-taskboard | push 2026-11-02 | SQLite: проекты/задачи/комментарии/relations/вложения; backlog→todo→in_progress→**in_review**→done; `taskboard_*` tools умеют **только** submit в in_review; headless JSON CLI + skill | SQLite-хранилище, доска, review-gate, CLI | tool-side запрет самоодобрения; никакого второго runtime | 328★ `[G]` |
| **dsh-team-control** (hunmer) | https://github.com/hunmer/dsh-team-control | 0.3.0, push 2026-11-18 | Control plane команды: лимит участников, субагенты с per-member model routing, **DAG авто-диспатч по завершении зависимостей**, broker fs/exec/net/env, SSE-панель | scheduler/dispatch, DAG, permissions, live UI | брокер четырёх доменов прав на участника | 34★, 3 651 dl/mo `[G][R]` |
| **@linxin666/dsh-client-ui-task-board** | https://github.com/zhu1090093659/dsh-web/tree/main/packages/dsh-task-board | 0.4.19, 2026-11-16 | Sidebar-канбан, карточки запускают **реальные DSH-сессии**, cron-расписание, host-side выполнение при закрытом браузере; +GitHub Issues, +team, +remote(phone) | доска, scheduling, remote surface | самый принятый board-плагин; расширения-провайдеры | 127 250 dl/mo; 10 512★ на весь монорепо `[G][R]` |
| **@nanmicoder/dsh-agent-teams** | https://github.com/NanmiCoder/dsh-agent-teams | 0.1.31 | Agent Teams: распределение задач, параллельное исполнение, коммуникация участников | multi-agent orchestration | лидер по адопции в нише | 3 022★, 63 227 dl/mo `[G][R]` |
| **dsh-super-kanban** (topmindspace) | https://github.com/topmindspace/dsh-super-kanban | 0.10.5, push 2026-11-17 | AI-канбан: выводит цели/прогресс/проблемы из сессий, hand-off сессий, подзадачи, артефакты, full-page+sidebar | board, acceptance criteria, deliverables | **acceptance criteria** и blockers как поля карточки | 127★, 4 224 dl/mo `[G][R]` |
| **dsh-plugin-teamflow** (MichaelShii) | https://github.com/MichaelShii/dsh-plugin-teamflow | 0.3.5, push 2026-11-17 | Конвейер triage→PRD→design→план→параллельная разработка→QA с переделкой→**acceptance**; 12 `teamflow_*` tools; папка на требование | pipeline-стадии, QA/rework, acceptance record | «防假交付» (защита от ложной сдачи) + resume с точки останова | 23★ `[G]` |
| **dsh-auto-review** (PerryLink) | https://github.com/PerryLink/dsh-auto-review | 0.15.3 | Вторая модель в approval-chain: read-only reviewer-субагент, структурный allow/deny с причинами, fail-closed | independent review | ревью как ответвитель approval, без своего графа | 253★, 7 050 dl/mo `[G][R]` |
| **dsh-taskboard** (cloader) | https://github.com/cloader/dsh-taskboard | 0.10.0, push 2026-11-17 | Задачи с проектом и моделью, ручной/cron запуск; новая сессия подхватывает todo и переводит в in-review | доска, scheduling, worker handoff | привязка карточки к модели | 89★, 8 253 dl/mo `[G][R]` |
| **@dsh-suite/plugin-team-board** | https://www.npmjs.com/package/@dsh-suite/plugin-team-board | 0.2.1 | Общая multi-agent доска (create/claim/transition/query) через Cordis service key | доска как **service** для других плагинов | контракт-сервис, не UI | 1 040 dl/mo `[R]` |
| **@mebular/dsh-plugin** | https://github.com/Windsander/Mebular/tree/main/packages/dsh-plugin | 0.3.4 | Кросс-девайсная память + **task-graph** между агентами; цепляется к рантайму Mebular | task graph, context/memory | распределённость между машинами | 222★, 2 937 dl/mo `[G][R]` |
| **dsh-beads-panel / dsh-beads-viewer** | https://github.com/LiuPack/dsh-beads-panel · https://github.com/Rick1125/dsh-beads-viewer | 1.0.0 / 0.x | Панели Beads в sidebar: фильтры ready/in-progress/open, описание/зависимости/комментарии, create/claim/close через `bd` CLI | **Beads-хранилище** (тот же субстрат) | только чтение/ручные действия, без планировщика | 757 dl/mo, 0★ `[G][R]` |
| **dsh_workflow** (omdsh-dev) | https://github.com/omdsh-dev/dsh_workflow | push 2026-08-13 | UltraCode-подобный слой: генерируемый, сохраняемый, управляемый, наблюдаемый, **возобновляемый** workflow | orchestration, resume, observability | «governable» как явная цель | 159★ `[G]` |

Прочее, что важно знать, но не вошло в таблицу: `dsh-kanban` (@alpacachen, stages+approve/send-back), `dsh-plugin-mission-control`, `dhs-multi-agent-plugin` (li3nga: planner→validator→DAG, 2★), `wb-exec` (dispatch lock + worktree + `needs_human`), `dsh-research-report` (evidence ledger, verification verdicts), `dsh-agent-teams` (второй форк, @chenxu233).

---

## 2. Топ-5 ближайших аналогов

1. **tt-wang/dsh-agent-swarm** — самая близкая полная вертикаль: план графа → воркеры в изолированных worktree → **приёмка только не-автором** → owner получает решение только когда оно нужно. Совпадает с MyWork по 4 из 6 подсистем (graph, worker, review, decisions). Отличие MyWork: Beads как system of record, детерминированный (не LLM) планировщик, отдельный integrator, six-column board. Брать: «потолки не сбрасываются resume», bracket-коды + next step «`[P]`».
2. **Jarad-z/dsh-goalmesh** — самые близкие **семантика исполнения и терминология**: `attempt`, lease с fencing, типизированные зависимости, replay. Отличие MyWork: durable ledger на Beads/SQLite вместо памяти запуска, планировщик и integrator как отдельные роли, мультисессионная работа (GoalMesh — foreground-параллелизм, detached/retry в планах). Брать: `failure_mode` и `dependency_failure` политики, attempt-fenced leases `[G]`.
3. **miuzel/dsh-graph** — ближайшая **модель данных**: цели → критерии → attempts → доска, event-stream в `.dsh-graph`. Отличие MyWork: детерминированный порядок, lease-гард от двойного исполнения, review/integrator. Брать: «контекст-карточки» на цель и портируемый файловый event log для аудита `[G]`.
4. **shengsheng90/DSH-taskboard** — ближайший **SQLite + доска + review-gate** с реальной адопцией (328★): tools воркера физически не могут закрыть задачу. Отличие MyWork: граф зависимостей и планировщик вместо ручного claim, attempts/lease, независимый ревьюер вместо перевода карточки. Брать: tool-side границу «worker ≠ reviewer» и headless JSON CLI как агентный интерфейс `[G]`.
5. **hunmer/dsh-team-control** — ближайший **диспетчер**: DAG авто-запускает задачи при завершении зависимостей, у каждого участника ограничены fs/exec/net/env, живая SSE-панель. Отличие MyWork: durable-граф и попытки с lease вместо in-memory DAG одной сессии, независимое ревью, human decisions. Брать: permission-broker по четырём доменам на участника `[G]`.

Почему не они в топ-1: `@linxin666`-борд (10 512★ на монорепо, 127 k dl/mo) — лидер по адопции, но это UI+крон без attempts/lease/review-ролей; `@nanmicoder/dsh-agent-teams` (3 022★, 63 k dl/mo) — лидер в multi-agent, но без графа-системы-записи и приёмки. Оба — конкуренты за внимание, не за подсистему.

---

## 3. DSH marketplace / registry

- **Официального рынка как сервиса нет.** Официально специфицирован только *формат индекса* (format 1, один JSON: `plugins[].versions[].source` = npm или git+commit, `engines.dsh`, сортировки `github_stars`/`npm_weekly_downloads`, лимит 128 МиБ, 2xx без редиректов). Включается экспериментальным бандлом **Custom plugin indexes** → вкладка **Discover** + read-only tool `plugin_market`. Прямая цитата: «DSH ships no index source», «DSH checks the file format but not those claims» `[C]` — https://deepseek-harness.github.io/deepseek-harness/en/guide/plugin-market.md
- **Генератор индекса:** `apps/plugin-market-generator`, запуск `pnpm --filter @deepseek-ai/dsh-plugin-market-generator start --input plugins.txt --output site/index.json --title "Team plugins"`; кэш `.plugin-market-cache`; звёзды только при `GITHUB_TOKEN` `[C]` — https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/plugin-market-generator/README.md. **В локальном чекауте `C:\Reposit\deepseek-harness\deepseek-harness` этого app нет** (`apps/`: cli, desktop, desktop-host, web), поэтому локально не проверялось `[H]`.
- **Де-факто реестр сообщества — awesome-dsh-plugin:** 11 949 плагинов, 23 категории, `plugins.json` 16.85 МБ, обновлён 2026-11-18; тот же список как format-1 индекс: `https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json`, зеркала `awesome-dsh-plugin.com/index.json` и `dshmarket.com/index.json`; репозиторий 25 096★ `[C][G]`.
- **`dshmarket`** (установлен локально, 1.66.8; в каталоге 1.73.20): читает `plugins.json` **живьём при каждом открытии, без снапшота**; ставит **только из curated-реестра** awesome-dsh-plugin; `DSHM_REGISTRY_URL` для зеркала; install-endpoint — same-origin POST; рестарт только с loopback; репозиторий 12 869★ `[C]` (package.json + README локально) / https://github.com/dsh-market/dsh-market
- **Конкурирующие рынки/каталоги:** `dsh-plugin.org` (`dsh-plugin` 2.4.0, заявляет «6 000+ проверенных из 23 000+ проиндексированных» `[P]`), `dsh-plugin-shop-catalog` (LivXue) `[R]`, DSH Get (`dshget.com`, снапшот `bobby-sheng/dshget-data`) `[P]`, `dsh-find-plugin` (поиск по GitHub topic), `dsh-star-radar`, `awesome-dsh-plugin-feed` (зеркало npmmirror), `@99galaxy/dsh-plugin-market`, `dsh-plugin-hub`, `dsh-plugin-registry` (beancookie) `[R][G]`.
- **Расхождение в цифрах:** README `dshmarket` говорит «4200+ plugins», живой каталог — 11 949 `[C]`; заявления «6000+/23000+» не воспроизводимы публичным API `[P]`.
- **Категории каталога** (для позиционирования): ui 2397, tools 1677, session 928, **workflow 724**, dev 664, usage 647, model 602, memory 510, theme 429, skill 429, notify 401, fun 387, remote 340, security 305, browser 231, docs 228, market 148, agi 89 `[C]`.
- **Насыщенность ниши** (по описаниям каталога): kanban/task board — **66** плагинов, swarm/multi-agent/orchestrator — **127**, subagent — **432**, acceptance/independent verification — **20**, Beads/`bd` — **3** `[C]`.

---

## 4. Что это значит для MyWork

- **Не продавать «ещё один канбан».** 66 досок и 127 оркестраторов при 20 плагинах про приёмку и 3 про Beads: свободен именно слой **durable-исполнения с аудитом**. Позиционирование: «execution engine для multi-agent с доказуемой приёмкой», доска — поверхность, а не продукт; категория в каталоге — `workflow` (724), не `ui`.
- **Заимствовать у GoalMesh:** attempt-fenced leases, типизированные результаты зависимостей, политики `collect_all/fail_fast/quorum` и `fail/skip/partial`, replay из durable event log. Это прямое усиление подсистемы attempts+lease, где у MyWork уже есть терминология, но нет публичного контракта `[G]`.
- **Заимствовать у agent-swarm и DSH-taskboard:** потолки бюджета, не сбрасываемые resume; стабильные bracket-коды ошибок с исполнимым next step; жёсткая tool-side граница «worker может только отправить на ревью»; headless JSON CLI как агентный интерфейс `[P]`.
- **Заимствовать у team-control и `@linxin666`:** permission-broker по fs/exec/net/env на участника; cron + host-side исполнение при закрытом браузере; remote-bridge, чтобы телефон читал тот же ledger — это дешёвый способ получить «доску в кармане» `[G]`.
- **Дифференциаторы, которые надо явно заявить:** Beads как system of record (у конкурентов SQLite/файлы/память), **детерминированный** планировщик вместо LLM-планирования на ходу, отдельная роль integrator, независимый ревьюер как роль графа, six-column board + очередь human decisions `[H]`.
- **Дистрибуция:** путь в `dshmarket` — только PR в awesome-dsh-plugin (рынок ставит лишь из curated-реестра); плюс собственный format-1 индекс официальным генератором. Это отдельная задача, не этот срез `[C]`.

---

## 5. Пробелы и уверенность

- Факты о market/index и цифры каталога — высокие (`[C]`, живой API + офиц. гайд). Аналоги описаны **по README/каталогу, без аудита кода** → `[P]` для утверждений «что внутри».
- GoalMesh и agent-swarm **не проиндексированы** в awesome-каталоге (найдены через `dsh-plugin.org`/GitHub), их 4★ и 1★ — реальные, но это фактически прототипы; их ценность для MyWork — в терминологии и семантике, не в адопции.
- Не проверялось: лицензии всех аналогов, наличие lease-fencing в коде (только README), актуальность `dsh-plugin.org`-страниц, содержимое `apps/plugin-market-generator` (в локальном чекауте отсутствует).
- Download/stars — снимок 2026-11-19; `[R]`/`[G]`, дрейфуют ежедневно.
