# INDEX — W3 Ecosystem: аналоги, официальные возможности, adoption matrix

**Задача:** `task-3`. **Дата:** 2026-11-19. **Scope:** `.work/analysis/2026-11-19/ecosystem/`. Внешние данные — untrusted; ничего не устанавливалось, live-профиль и checkout'ы не изменялись.

## Файлы

| Файл | Содержание | Строк |
|---|---|---|
| [REPORT.md](REPORT.md) | Решение-grade синтез: аналоги vs дополнения, ADOPT/BORROW/KEEP-OWN/RETIRE, differentiation statement, риски дублирования, предложения для W4 | ~120 |
| [01-installed-plugins.md](01-installed-plugins.md) | Матрица установленных сторонних плагинов: live vs staged версии, роль, перекрытие, что перенять, риск 0.2.2, evidence | ~120 |
| [02-official-capabilities.md](02-official-capabilities.md) | Официальные 0.2.2 пакеты/бандлы: что дают, контракты/точки расширения, вердикты; retired/optional бандлы; отсутствие memory | ~120 |
| [03-community.md](03-community.md) | Публичная экосистема: npm/GitHub/каталоги, **top-5 ближайших аналогов (agent-swarm, goalmesh, dsh-graph, DSH-taskboard, team-control)**, маркетплейсы/format-1 index, насыщенность ниши, borrow/avoid. **Объединён с `sub-03-community.md`** (существование/stars проверены W3) | ~120 |
| [04-ui-patterns.md](04-ui-patterns.md) | linxin task-board/web-all/remote-web-ui vs MyWork board: колонки, slots/seats, inspector, DnD, SSE, auth/remote; COPY/AVOID/KEEP-OWN. **Объединён с `sub-04-ui-patterns.md`** (код-якоря проверены W3; поправка про 0.4.12) | ~110 |
| *(от Lead)* [sub-03-community.md](sub-03-community.md) | Исходный срез Lead-субагента по публичным аналогам и рынку; прочитан, ≥3 утверждения проверены лично, интегрирован в 03 | 82 |
| *(от Lead)* [sub-04-ui-patterns.md](sub-04-ui-patterns.md) | Исходный UI-срез Lead-субагента (чтение кода linxin 0.4.4); прочитан, ≥3 якоря проверены, интегрирован в 04 | 88 |
| [05-recommendations.md](05-recommendations.md) | Полные таблицы решений: A1–A9 ADOPT, B1–B10 BORROW, C1–C10 KEEP-OWN, D1–D6 RETIRE, avoid-list, differentiation, open questions | ~110 |
| *(от Lead)* [sub-01-installed-plugins.md](sub-01-installed-plugins.md) | Дубль-срез от Lead-субагента по установленным плагинам; **прочитан, 4 load-bearing утверждения проверены лично, интегрирован в 01** (§4) и в REPORT | 84 |
| *(ожидаются от Lead)* `sub-03-community.md`, `sub-04-ui-patterns.md` | Дубли-срезы от Lead-субагентов; при появлении сверяются и при необходимости сводятся с 03/04 (провизорные версии уже полные) | — |

## Top findings (с источниками)

1. **Live-профиль содержит два retired-бандла 0.2.2**: `@deepseek-ai/dsh-experimental-agent-team-profile` и `@deepseek-ai/dsh-experimental-schedule-bundle`; в 0.2.2 они в `RETIRED_BUNDLES`, app-boot удаляет их из профиля при загрузке. — `TAG:packages/util/official-bundles/src/bundles.ts`; `C:\Users\Dmitry\.dsh\profiles\web\package.json` [C]
2. **Официальный Agent Teams = durable shared task DAG в дереве субагентов**, не кросс-процессный task graph: CAS `revision`, `blockedBy`, advisory `writeScopes`, `maxTasks=256`, состояние в Lead Session log+projection, обязательный `sessionPersistence`, «Members share one checkout»; нет attempts/lease/review/integration/audit. — `TAG:packages/team/agent-team/README.md`; `TAG:docs/subsystems/agent-team.md` [C]
3. **Auto Review ≠ независимое ревью**: это LLM-authorization gate каждого вызова инструмента до исполнения (`AUTO_REVIEW_DENIED/FAILED`), не вердикт по завершённой работе. — `TAG:packages/experimental/auto-review/README.md`; `src/index.ts:1-11` [C]
4. **Официальной memory-подсистемы в 0.2.2 нет** (в `packages/**` только тестовые фикстуры памяти); context/compaction/spill — управление контекстом. — `git ls-tree -r TAG | Select-String '/memory'` [C]
5. **Ближайший UI/execution-аналог — linxin task-board family**: 0.4.4 live → 0.4.12 staged → 0.4.19 npm (2026-11-16), dl≈123 461, repo 10 512★; 5 колонок `backlog/todo/running/done/failed`, реальные DSH-сессии, cron, JSON-ledger. — `...\dsh-client-ui-task-board\README.md`; `src/core/tasks.ts:11,420`; registry.npmjs.org; api.github.com [C]/[R]
6. **MyWork board строже**: 6 видимых lane (`queue/ready/active/review/error/done`) над 16 состояниями/9 зонами; серверные `moves` и pure-функции DnD; SSE revision+cursor с coalesced refetch; evidence bodies on demand. — `packages/web/src/client/board/lanes.ts:27-63`; `board/moves.ts:1-18`; `client/feed.ts:1-34,381` [C]
7. **Публичный аналог review-gate без durable-слоя** — `dsh-team-conductor` (definition of done, submitted→Lead review, availability idle/awaiting-review/failed). — https://github.com/LittleAlety/dsh-team-conductor ; https://awesome-dsh-plugin.com/p/LittleAlety/dsh-team-conductor/ [R]
8. **Прямое подтверждение модели «агент не закрывает задачу»** — `DSH-taskboard` (shengsheng90): SQLite, `backlog→todo→in_progress→in_review→done`, agent tools могут только submit в in_review. — https://github.com/shengsheng90/DSH-taskboard [R]
9. **Ниша уточнена (delta sub-03):** «durable attempts + independent review + audit» **не пуста полностью** — семантика attempts+lease/приёмки уже есть в прототипах: `Jarad-z/dsh-goalmesh` (★4, attempt-fenced child-scoped leases, DAG, replay), `tt-wang/dsh-agent-swarm` (★1, приёмка не-автором, worktree-воркеры), `miuzel/dsh-graph` (★26, attempt как first-class, event-stream), `hunmer/dsh-team-control` (★34, DAG auto-dispatch, permission-broker). Но нет продукта с адопцией+durable system-of-record+аудитом; MyWork-уникальность сужается до Beads + детерминированный scheduler + integrator + evidence/audit + human decisions. — GitHub API (звёзды/pushed проверены W3 2026-11-19) [C]; внутренности [P]
10. **Крупнейший multi-agent аналог по звёздам** — `@nanmicoder/dsh-agent-teams` 0.1.30 (★3 003, dl≈61 173); форк `@chenxu233/dsh-agent-teams` несовместим (та же row `agent-teams`). — registry.npmjs.org; awesome-dsh-plugin.com [R]
11. **Ещё аналоги**: `dsh-super-kanban` 0.10.5 (blockers/acceptance criteria/deliverables), `@dsh-suite/plugin-team-board` 0.2.1 (create/claim/transition/query поверх Cordis service), `dsh-workflow` (resumable workflows с worktree isolation), `@michengai/dsh-automation` 1.0.28 (dl≈42 368, scheduled coding runs), `dsh-gungnir`/`dsh-research-report` (evidence/verdict), `dsh-approval-gate` (fail-safe human gate), кластер memory (engram/engramory/noema/opencontext). — `03-community.md` §2 [R]
12. **Установленные плагины в основном дополняют MyWork**: dsh-context (context dashboard), auto-continue (сетевые обрывы), dshmarket/dsh-plugin (дистрибуция), remote-web-ui/lanmode (remote), catppuccin (темы), locale-плагины, opencode-session/usage, modsearch, misakanet (failure lessons). — `01-installed-plugins.md` §1 [C]/[R]
13. **Риски live-профиля**: (a) `lanmode` + `remote-web-ui` дублируют remote-путь; (b) три пути русификации (`dsh-rus`, `dsh-locale-ru`, `dsh-locale-ru-plugins`) при провалившемся drift-аудите (64 записи); (c) **linxin/remote/lanmode/catppuccin установлены, но неактивны** — runtime-состояние не пишется с 2026-10-17 (task-board ledger, usage snapshots), при MyWork state 2026-11-07; orphan-патч-строки `web-ui-*` остались. — `C:\Users\Dmitry\.dsh\profiles\web\package.json`; `cordis.patch.yml`; mtime-проверка; `.work/reports/dsh-migration-2026-10-31.md:43-56`; сверка с `sub-01` [C]
14. **Live-рантайм 0.2.0-rc.2 vs точный пин MyWork 0.2.1-rc.5**; app-boot **молча** уводит несовместимый бандл в `skippedBundles`, гейт читает только peer `@deepseek-ai/dsh*` (`includePrerelease`), `engines.dsh` не читается → «preflight passed» ≠ «works»; нужен peer с верхней границей + свой preflight. — `C:\Reposit\deepseek-harness\deepseek-harness\package.json`; `rt\packages\boot\app-boot\src\profile.ts:655-690`; `plugin-compatibility.ts`; `...\node_modules\@dsh-mywork\controller\package.json` [C]
15. **Официальный plugin-market не имеет своего индекса**: Discover показывает только добавленные пользователем индексы; есть генератор `index.json` (`apps/plugin-market-generator`) — готовый канал дистрибуции MyWork. — `TAG:packages/experimental/plugin-market-bundle/README.md`; `TAG:apps/plugin-market-generator/README.md` [R]
16. **Официальный forge/worktree — ближайшая платформенная замена части integrator**: change-request panel + `create_worktree` + `worktree` service (optional bundle). — `TAG:packages/experimental/forge-bundle/README.md` [R]
17. **Маркетплейс (delta sub-03):** официального рынка-сервиса нет — только формат индекса (format 1), включаемый experimental-бандлом; Discover показывает лишь добавленные пользователем индексы; генератор `index.json` есть в 0.2.2. Де-факто реестр — `awesome-dsh-plugin.com` (11 949 плагинов, **23 категории**; W3 независимо пересчитал: ui 2397, workflow 724, memory 510, agi 89…). — https://awesome-dsh-plugin.com/plugins.json; `TAG:apps/plugin-market-generator/README.md`; `TAG:packages/experimental/plugin-market-bundle/README.md` [C]
18. **Насыщенность ниши (delta sub-03, методозависимо):** kanban/task-board ≈60–66, swarm/multi-agent/orchestrator 127, subagent ≈402–432, **acceptance/independent verification 20**, **Beads 3** → соревноваться в UI бессмысленно; свободен слой durable-исполнения с аудитом; категория для позиционирования — `workflow` (724), не `ui`. — awesome-dsh-plugin.com/plugins.json (W3 independent recount) [C]/[G]
19. **UI-паттерны (delta sub-04, проверено по коду):** COPY — apply-guard против двойного apply (`TB/src/client/apply-guard.ts:21,33`), `data-dsh-panel-entry` для скинов (`native-panel.tsx:39-49`), карта host-error→текст+retry + degraded-маршрут (`host-api.ts:47-72`), «назад в чат» через `layout.selectPanel(null)`, архив как toggle-view, `dsh.compatibility`-матрица; AVOID — жёсткие `dsh.client.inject`/`inject`, мутабельный модульный `t`, LocalStorage как второй источник истины, 2-колоночный DnD без клавиатуры, `<div role=dialog>` без focus-trap, запись профильного патча. MyWork-контракт (`inject=['slots','locale']`, `PANEL_ORDER=30`, `store:viewStore`, `showModal`, `aria-keyshortcuts`, `reconnecting`) проверен. [C]/[P]
20. **Поправка к sub-04:** staged-версия 0.4.12 **существует** в `C:\DSH-Backups\migration-20261031-rc5\staging-home\...\@linxin666\dsh-client-ui-task-board\package.json` (v0.4.12, mtime 2026-10-31); в live-профиле 0.4.4, latest npm 0.4.19. [C]

## Источники и endpoints (для воспроизведения)

- Upstream: `git -C C:\Reposit\deepseek-harness\deepseek-harness show "analysis-dsh-v0.2.2-rc.5:<path>"`; `git ls-tree -r --name-only analysis-dsh-v0.2.2-rc.5` (в тексте — `TAG:`).
- Live-профиль (READ-ONLY): `C:\Users\Dmitry\.dsh\profiles\web\package.json`, `cordis.patch.yml`, `node_modules\<pkg>\package.json|README.md`.
- Staged: `C:\DSH-Backups\migration-20261031-rc5\staging-home\profiles\web\node_modules\...`.
- Ledger: `.work/reports/dsh-migration-2026-10-31.md`.
- npm: `https://registry.npmjs.org/-/v1/search?text=dsh-&size=250`; `https://registry.npmjs.org/<pkg>`.
- Каталог: `https://awesome-dsh-plugin.com/plugins.json` (11 949 записей; source `https://github.com/awesome-dsh-plugin/awesome-dsh-plugin`).
- GitHub: `https://api.github.com/repos/<owner>/<repo>`.
- Marketplace-каталоги плагинов: `awesome-dsh-plugin.com`, `dshmarket.com`, `dsh-plugin.org`; официальный формат индекса — `TAG:.agents/notes/implemented/feature/2026-10-02-plugin-market-index-format.md`.

## Открытые вопросы (для W4/owner)

1. Активность linxin/remote/lanmode: **частично снято** — runtime-состояние показывает неактивность с 2026-10-17 (см. finding 13); остаются orphan-патч-строки и вопрос, почему MyWork state пишется на live 0.2.0-rc.2 при точном пине 0.2.1-rc.5 — зона W2.
2. Изменились ли client slots/seats, `dsh.client.inject`, client-модули в 0.2.2? — зона W1; влияет на A3/A4.
3. Есть ли в MyWork собственные roster/mailbox/teammate-creation для retirement (D2)? — зона W2.
4. Нужен ли MyWork режим «team run» через official Agent Teams (A8) или это scope creep? — решение owner/Lead.
5. Публиковать ли MyWork через официальный plugin-market/каталоги (A6/Dist) и под каким именем/лицензией? — решение owner.
6. Консолидировать ли локализацию и оставить один remote-путь/маркетплейс перед cutover (D6)? — решение owner.
