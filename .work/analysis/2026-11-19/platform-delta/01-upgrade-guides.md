# 01 — Upgrade-guide'ы диапазона 0.2.1-rc.5 → 0.2.2-rc.5

Метод: `git -C C:\Reposit\deepseek-harness\deepseek-harness ls-tree -r --name-only analysis-dsh-v0.2.2-rc.5 -- docs/upgrade-guide/v0.2.2-*` и чтение всех `guide.md` (48 новых записей, каждая ~1–4 КБ, hand-written breaking-change). Плюс 14 записей, backfilled в диапазоне (`v0.2.1-rc.1`, `v0.2.1-rc.3`), и изменённая `v0.2.1-alpha.1/team-direct-inbox`. Уровни: [C] док/код тега, [R] риск, [G] пробел, [P] предложение.

Severity: `BREAKS` — ломает код/конфиг MyWork; `CHANGES-SEMANTICS` — меняет поведение, требует проверки; `OPPORTUNITY` — можно принять; `NONE` — к MyWork не относится.

## Новые гайды v0.2.2-alpha.2 (22)

| Гайд | Суть | Verdict | Severity |
|---|---|---|---|
| context-menu-target | `MenuTarget`→`ContextMenuTarget`, `menuTarget`/`useMenuTarget`→`contextMenuTarget`; иконки `{key,src?}` | client, см. 05 | BREAKS (client) |
| cordis-loader-entry-trees | Loader follows 1.0.0-rc.8/Include 1.1.1: `EntryTree.write()`→`commit(change)`; `applyEntryPatches` всегда клонирует; Include journal/flush | boot, см. 03 | CHANGES-SEMANTICS |
| css-anchored-menus | удалены `useAnchoredPosition`/`AnchoredPositionOptions`; `Menu.getAnchorRect`→`anchorRef`/`anchorPoint` | client, см. 05 | BREAKS (client) |
| cua-source-dev-helper | dev bundle id для CUA | не относится | NONE |
| desktop-stable-channel | `latest`→`stable` канал Desktop | не относится | NONE |
| forge-git-permissions | Forge Git через Session permissions | не относится | NONE |
| forge-worktree-entry | Plugins page → Change requests & worktrees | не относится | NONE |
| fs-observation-policy-default-off | row `fs-observation-policy` теперь `disabled: true`; `write` перезаписывает, `edit` без prior read; `apply_patch` добавлен в dsh-base и Web standard preset | агентские tool-поведения; MyWork промпты/пресеты воркеров должны не рассчитывать на `FS_NOT_OBSERVED` | CHANGES-SEMANTICS |
| llm-error-builtin-codes | `new LlmError(code)` только builtin codes | MyWork не конструирует `LlmError` [C] | NONE |
| llm-request-purpose-declarations | `GenerateOptions.purpose` через declaration merging | NONE | NONE |
| pi-ai-request-image-count | `maxRequestImages` 50 + image offload | NONE | NONE |
| projection-event-frames | кадры проекций `{key,value}` → `{changes[]}`; новый `ctx.sessionProjections.onEventChanged` | MyWork не читает projection-стримы [C: grep] | NONE |
| projection-released-checkpoint | released unit остаётся в `checkpoint(session)` | NONE (не регистрирует unit) | NONE |
| projection-snapshot-scope | `snapshot` считает только возвращаемые unit; `cachedSnapshot` deprecated; `session.list` summary без `contextPressure`/`contextBreakdown` | MyWork из `controller.list` читает только `sessionId` (`dsh-session.ts:806-809`) | NONE |
| retained-ptc-timeout | cooperative stop для retained PTC | NONE | NONE |
| schedule-agent-tools | тулы `schedule_create/list/view/edit`; `schedule_update/delete` удалены; `rrule`+`target`; Host-wide; subagent получает `subagent_session` | MyWork не использует платформенный schedule; [R] если пресеты MyWork инструктируют модель по старым тулам | NONE (проверить пресеты) |
| schedule-remote-host-tasks | Host-wide service API (view/list/edit), typed timing; session-bound update/delete удалены | NONE | NONE |
| sdk-run-commands | SDK `run()` распознаёт native commands, возвращает `RunResult` | NONE | NONE |
| session-header-menu | кастомные Web-композиции обязаны дать `contextMenus` для copy/download/feedback | client, см. 05 | BREAKS (client composition) |
| subagent-explicit-reasoning | `reasoning_effort` в delegation-тулах отклоняется без `provider`+`model` | MyWork-контракты содержат `reasoning_effort` (`packages/contracts/src/team.ts:90`), но запуск идёт через prompt/`selectModel`, не через tool [C структурно] | CHANGES-SEMANTICS (низкий) |
| web-search-credential-modes | per-capability endpoint/credential | NONE | NONE |
| web-search-default-provider | default → DeepSeek Search API, Exa/Perplexity удалены | NONE | NONE |

## Новые гайды v0.2.2-alpha.3 (5)

| Гайд | Суть | Verdict | Severity |
|---|---|---|---|
| chat-process-activity-context | `ProcessActivity` +`context`; `RunningProcessActivity` | client, см. 05 | BREAKS (client, exhaustive switch) |
| office-kit-package | `dsh-office-to-pdf`→`dsh-office-kit` | NONE | NONE |
| office-operation-tools | office skills → tool-activated `office_render/convert/recalculate` | NONE | NONE |
| office-skill-resources | `DSH_BUNDLED_OFFICE_SKILLS` убран | NONE | NONE |
| subagent-names | агенты адресуются именами: `send_message({agent})` (не `agent_id`), `interrupt_agent({agent})`, `list_agents` → `{name,status,description}`, Team task `owner` вместо `ownerId`, `subagent/catalog` payload **v3** | MyWork не вызывает платформенные subagent-тулы [C: agent_id в MyWork — собственная SQLite-схема]; но persisted-сессии с subagent-каталогами v3 **не откроются** старыми релизами → учитывать в cutover/rollback | BREAKS (для старых процессов/mixed-версий) |

## Новые гайды v0.2.2-rc.1 (18)

| Гайд | Суть | Verdict | Severity |
|---|---|---|---|
| account-notification-fields | generic notifications вместо bonuses | NONE | NONE |
| account-remote-provider | concrete `deepseek-account` service | NONE | NONE |
| archive-worktrees | архивация сессии может удалить чистый worktree; запись `plugin:worktree/created`; `retainOnArchive` | MyWork имеет `worktree-adapter`; [R] проверить, не архивирует ли он сессии, чьи worktree нужны | CHANGES-SEMANTICS |
| attachment-error-codes | `AttachmentError extends HarnessError`, persisted codes | NONE (свой evidence store) | NONE |
| cua-ax-read-limits / cua-hover-ax-only / cua-native-platform | CUA изменения | NONE | NONE |
| dsh-doc-skill | creator mode: 4 skill'а (`cordis-plugin-development`, `editing-cordis-compositions`, `cordis-composition-reference`, `agent-experience`) → один `dsh-doc`; документационный skill → `dsh-doc-writing` | MyWork не ссылается на эти имена [C: grep] — NONE; OPPORTUNITY для агентов MyWork | NONE/OPPORTUNITY |
| forge-change-request-overview / forge-pinned-diff / forge-review-reads | Forge API поля/коды (`stale`, `unsupported`) | NONE | NONE |
| plugin-update-method | `BundleInfo.updatable`→`update`; `ManagementError` +`unexpected-package` | MyWork не потребляет plugin-manager [C] | NONE |
| runtime-context-reminders | text `source.kind:'runtime-context'` обёрнут в `<system-reminder>`; clear markers `form:'snapshot', sections:[]` | MyWork зеркалит `SessionEvent` структурно, но не парсит runtime-context [G]; [R] при strict-parse | NONE/[R] |
| session-append-overloads | `Session.append` принимает массив event-кортежей; wrappers/test doubles обязаны поддержать оба overload | MyWork не подменяет `Session.append` [C: grep] | NONE |
| subagent-interrupt-default | базовый bundle и Web `standard/cordis/ptc` presets ставят `interrupt:false` на `tool-subagent-control` — у моделей больше нет `interrupt_agent` | NONE для MyWork-кода; влияет на политику профиля/пресетов | NONE |
| terminal-backend-cleanup-error / terminal-bundle-sidebar-backend | terminal errors и experimental terminal bundle | NONE | NONE |
| web-search-billing | `searchBilling/fetchBilling` | NONE | NONE |
| window-drag-regions | macOS Desktop drag regions | NONE для Web | NONE |

## Новые гайды v0.2.2-rc.3 / rc.4 (2)

| Гайд | Суть | Verdict | Severity |
|---|---|---|---|
| deepseek-refusal-code | refusal finish: `MALFORMED_RESPONSE`→`CONTENT_REFUSED` | MyWork не матчит `MALFORMED_RESPONSE` [C: grep] | NONE (проверить error-маппинг попыток) |
| web-search-deepseek-model-default | base больше не фиксирует searchProvider, выбор по route модели | NONE | NONE |

## Backfilled-записи (появились в диапазоне, но описывают поведение, УЖЕ входящее в таргет 0.2.1-rc.5) — 14

[C] `git diff --name-status v21..v22 -- docs/upgrade-guide` даёт новые `v0.2.1-rc.1/*` (2), `v0.2.1-rc.3/*` (12). Это не новая дельта, а **документация, которую прошлая миграция могла не учесть**; полезна как чек-лист допущений MyWork:

- `v0.2.1-rc.1/agent-instructions-chain-budgets` — `maxBytes` ограничивает user-global и project цепочки **раздельно** (итог до 2×).
- `v0.2.1-rc.1/subagent-control-tools` — `modelSelectionSettings`→`modelSelection`, discovery через `modelDiscovery: true`; путь к моделям детей. [R] если MyWork собирает свой preset для воркеров.
- `v0.2.1-rc.3/inbox-only-agent-wait` — **важно для MyWork-концепции доски**: изменения task-board больше не будят `wait_agent`; только inbox сообщения. [R] нельзя полагаться на «task update разбудит воркера».
- `v0.2.1-rc.3/session-follow-activation` — `session.follow` без `activate:true` больше не поднимает холодного Agent. [R] MyWork вызывает `controller.follow(...)` (`dsh-session.ts:771`) — проверить, передаётся ли activation-опция и достаточно ли её.
- `v0.2.1-rc.3/independent-session-forks` — обычные fork больше не пишут `parentSession` и не считаются subagent.
- `v0.2.1-rc.3/subagent-runtime-ownership` — удалён owner-параметр фабрик и registry tree queries.
- `v0.2.1-rc.3/team-projection` — проекция `agentTeam` не восстанавливает членов/почту; Team-mode menu, web-file-downloads (`canSaveAs=false` на Web), attachment-read-access (полный `ImageAttachmentRef`), web-search-defaults, ptc-caller-cancellation, generated-worktree-names — см. исходные guide-файлы.
- [P] Прогнать этот список против `dsh-session.ts`, `worktree-adapter`, `memory-native`, `web`-слоя в W2/W4; расхождения — кандидаты в задачи коррекции.

## Release-level

- [C] `git log --oneline --no-merges v21..v22 -- packages apps docs/upgrade-guide` — десятки merge/feat/fix; лидирующие темы: schedule (переписан), subagent (names/runtime), session projections/frames, plugin-manager (update method), web-search (deepseek API/billing), forge/office/cua/desktop (не относятся), Cordis/Loader/Include (см. 03), пакет `team/agent-team` (новый, см. 07).
- [C] Новые пакеты, релевантные MyWork: `packages/team/agent-team` + `tool-agent-team`, `packages/util/official-bundles`, `packages/session/message-quotes`, `packages/experimental/{action-cards,terminal-panel,forge-*}`, `packages/client/ui-{agent-team,context-menu,file-actions,file-drag}`.
