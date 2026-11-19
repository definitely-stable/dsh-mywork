# 06 — Persistence и формат сессий: 0.2.1-rc.5 → 0.2.2-rc.5

Уровни [C]/[R]/[G]/[P]. Канонический источник — `docs/persistence-changes/` (декларации + schema.json + compatibility). Все анкоры на `v22` = `analysis-dsh-v0.2.2-rc.5`.

## 1. Формат магистрали не менялся

- [C] Ни один новый persistence-change не поднимает версию: все решения `decision: same-version`, а тексты прямо фиксируют «SESSION_FORMAT_VERSION does not change» / «Session format version remains unchanged» (например `v22:docs/persistence-changes/2026-11-02-subagent-catalog-names.md`, `2026-11-02-team-task-owner-names.md`, `2026-10-27-subagent-settlement-attribution.md`).
- [C] Пакеты `packages/session/*` (включая `session-format-catalog`, `session-format-v3-to-v4`) сохраняют каталог форматов; `git diff --stat v21..v22 -- packages/session` = 221 файл, +4601/−563 — это функциональные изменения сервисов pending/фреймов/history, не новая версия формата.
- [C] `docs/persistence-changes/releases/` не получил новых версионных файлов в диапазоне (только регенерация существующих `*.schema.json` + `manifest.json`); новые записи добавлены в корень каталога.

## 2. Новые persistence-change декларации в диапазоне (8, все same-version)

| id | Суть | Влияние на MyWork |
|---|---|---|
| `2026-10-13-liveshare-share-viewer-principal` | `source.principal` в `user/message`/`agent/inbox/spliced`; optional displayName; адмиссия PremiumShare | NONE (MyWork не LiveShare; чужие reader'ы видят обычный user message) |
| `2026-10-19-session-team-mode` | новый event `team/mode` (required discriminator) | [R] только если MyWork/фабрики читают team-события из логов напрямую; older readers откажутся открывать такие сессии |
| `2026-10-22-action-card-status` | action-card статус в source `agent/inbox/spliced`/`developer/message`/`user/message` | NONE |
| `2026-10-25-skill-catalog-incomplete` | optional `incomplete:true` в skill-catalog source | NONE (MyWork skills свои, формат source не парсит) |
| `2026-10-27-retry-control-input` | source retry для пустых continuation-промптов | NONE |
| `2026-10-27-subagent-settlement-attribution` | optional `stopReason` в settlement notice | NONE |
| `2026-11-02-subagent-catalog-names` | `subagent/catalog` payload **v3** (имена детей); старые релизы **отвергают** v3 при нативной V4-адмиссии | [R] важно для mixed-version/cutover: после создания таких сессий откат на старый DSH невозможен; все процессы, открывающие тот же store, должны быть 0.2.2 |
| `2026-11-02-team-task-owner-names` | optional `ownerName` в durable Team-снапшотах; old projections (strict schema) отвергают запись | [R] то же для Team-сессий; projection stateVersion 7 |

## 3. Другие изменения персистентности

- [C] `packages/session-query` +3174/−433 и `packages/storage` +1436/−191 — новые возможности/расширения (FTS5-поиск, storage); для MyWork это [G] (не разобрано), но его собственная SQLite-схема (`packages/storage/src/migrations.ts`) от платформы не зависит.
- [C] `projection-released-checkpoint`: released unit остаётся в `ctx.sessionProjections.checkpoint(session)` — для plugin-кода, читающего checkpoint после unload; MyWork проекции не регистрирует → NONE.
- [C] `runtime-context-reminders`: новые `user/message` `source.kind:'runtime-context'` оборачиваются в `<system-reminder>`; clear-markers `form:'snapshot', sections:[]`; legacy-снапшоты обновляются один раз. Формат сессии и public helpers не менялись; **потребители, матчащие текст буквально, обязаны обновиться**. MyWork контролирует только `inspect().events` структурно — [G] проверить, нет ли литеральных матчей контекста/снапшотов в парсерах `dsh-session.ts`.
- [C] `archive-worktrees`: при архивации сессии worktree-сервис может удалить чистый checkout (record `plugin:worktree/created`, `retainOnArchive` off by default) — [R] для MyWork `worktree-adapter`/интегратора: если архивация сессий используется как lifecycle-шаг, worktree может исчезнуть. Проверить в W2.
- [C] `attachment-error-codes`, `cua-*`, `forge-*`, `office-*` — persistence-схемы регенерированы, но для MyWork NONE.

## 4. Выводы

1. [C] **Миграций формата сессий и «схлопывания» версий нет**: 0.2.2 читает 0.2.1-rc.5-сессии штатно (все изменения — optional поля / same-version). Риск направления «вперёд» отсутствует.
2. [R] **Риск направления «назад»**: сессии с `subagent/catalog` v3 и Team-задачами с `ownerName` (а также `team/mode`) старый 0.2.1-rc.5 прочитать не сможет — cutover должен быть однонаправленным, с остановленными писателями и свежим снапшотом (совпадает с требованием migration-ledger «stop writers, take coherent snapshot»).
3. [P] В W2 проверить два конкретных места MyWork: (а) парсеры `inspect().events` на литеральные runtime-context/team-события; (б) lifecycle архивации сессий vs `worktree-adapter` — не теряются ли checkout'ы.
4. [G] `docs/persistence-changes/historical-formats/*.schema.json` и `releases/*.schema.json` массово регенерированы (M-файлы) — это следствие обновления схем, новых форматов не добавляет.
