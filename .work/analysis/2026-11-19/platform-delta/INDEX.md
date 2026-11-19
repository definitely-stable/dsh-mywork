# INDEX — W1: DSH platform delta 0.2.1-rc.5 → 0.2.2-rc.5

Задача: `task-1` «W1: DSH platform delta 0.2.1-rc.5 → 0.2.2-rc.5 relevant to MyWork». Дата: 2026-11-19. Владелец: `platform-delta`.

## Файловая карта

| Файл | Содержание | Строк (ориентир) |
|---|---|---|
| [REPORT.md](REPORT.md) | решение-grade синтез: сводная таблица изменений, compat/admission, «что не изменилось», persistence, варианты политики, риски | ~170 (≤250) |
| [01-upgrade-guides.md](01-upgrade-guides.md) | все 48 новых гайдов v0.2.2-* и 14 backfill v0.2.1-rc.*; классификация relevance/severity | ~90 |
| [02-compat-admission.md](02-compat-admission.md) | `evaluatePluginCompatibility`, engines.dsh vs peer, exact vs range, bundle vs plugin, failure mode, версия хоста, последствия и фикс | ~75 |
| [03-plugin-boot-cordis.md](03-plugin-boot-cordis.md) | Cordis 4.0.5→4.1.0, Loader/Include 1.1.0, entry-tree/journal semantics, app-boot API removal, official-bundles, startup diagnostics, preset/skills | ~55 |
| [04-host-services.md](04-host-services.md) | seam'ы MyWork через `ctx.get` (sessionController, agents/commands, tokenMeter, llm, webServer/connection, telemetry) + platform diffs; что не потребляется | ~65 |
| [05-client-web.md](05-client-web.md) | клиентский/веб-контракт (интеграция slice из Lead-субагента + 5 независимых проверок) | ~55 |
| [06-persistence-session.md](06-persistence-session.md) | отсутствие миграции формата, 8 новых same-version деклараций, rollback-ограничения, worktree/runtime-context риски | ~50 |
| [07-capabilities-new.md](07-capabilities-new.md) | adopt/borrow/keep-own по официальным возможностям 0.2.2 (интеграция slice из Lead-субагента + проверки) | ~55 |
| `sub-05-client-web.md` | сырой материал Lead-субагента 05 (полная таблица ~25 изменений) | 92 |
| `sub-07-new-capabilities.md` | сырой материал Lead-субагента 07 (матрица ~22 возможностей) | 81 |

Теги: `v21:` = `analysis-dsh-v0.2.1-rc.5:` (`b830ec950`), `v22:` = `analysis-dsh-v0.2.2-rc.5:` (`9c2670d3`). Уровни: [C] код/док, [R] риск/вывод, [G] пробел, [P] предложение, [H] историческое.

## 15 главных находок

| # | Находка | Анкор | Severity |
|---|---|---|---|
| 1 | Exact-пин MyWork `engines.dsh: "0.2.1-rc.5"` + peer `@deepseek-ai/dsh 0.2.1-rc.5` ⇒ на runtime 0.2.2-rc.5 оба bundle denied/skipped (плагин отсутствует) | MyWork `packages/controller/package.json:29-34`, `packages/web/package.json:38-44`; `v22:packages/boot/app-boot/src/plugin-compatibility.ts:87-108` | **BREAKS** |
| 2 | Admission-код не менялся: `plugin-compatibility.ts`, `compatibility-preflight.ts`, `profile-compatibility.ts` идентичны tag1↔tag2; изменилась только runtime-версия (app-boot 0.2.2-rc.5) | `git diff --stat v21..v22 -- packages/boot/app-boot/src/{plugin-compatibility,compatibility-preflight,profile-compatibility}.ts` → пусто; `v22:…/plugin-compatibility.ts:44-53` | [C] факт |
| 3 | `engines.dsh` при наличии решает один, peerDependencies игнорируются; иначе — все `@deepseek-ai/dsh*` peers; exact/range/deprecated workspace-правила | `v22:packages/boot/app-boot/src/plugin-compatibility.ts:55-84`; guide `v0.2.1-alpha.3/plugin-engines-dsh` | CHANGES-SEMANTICS (для политики) |
| 4 | Несовместимый **bundle** не даёт warning, а пропускается целиком (`skippedBundles`); denied plugin-row → `disabled: true`; Include, достигающий denied-плагина, опускается | `v22:packages/boot/app-boot/src/profile.ts:699`; `compatibility-preflight.ts:74-118`; `README.md:56` | BREAKS-механизм |
| 5 | Node-floor DSH: tag1 `^22.19.0 \|\| >=24.0.0` → 0.2.2-rc.1+ `>=24.9.0` (commit `cfb65d3bb2`); backfill-гайд v0.2.1-rc.2/node-24 противоречит манифесту tag1 | `v21:package.json`, `v22:package.json` engines; `v22:scripts/ci-workflow.spec.ts:40` | CHANGES-SEMANTICS (низкий) |
| 6 | Cordis 4.0.5→4.1.0, Loader 1.0.6→1.1.0, Include 1.0.10→1.1.0: `EntryTree.write()`→`commit(change)`, `applyEntryPatches` всегда клонирует, Include journal/flush, self-disposal bundle-row не переживает рестарт | `v22:docs/upgrade-guide/v0.2.2-alpha.2/cordis-loader-entry-trees/guide.md:10-16`; `git diff v21..v22 -- vendor/*` (21 файл) | CHANGES-SEMANTICS |
| 7 | app-boot API break: `PROFILE_TEMPLATES`/`DEFAULT_PROFILE_BUNDLES`/`OPTIONAL_BUNDLES`/`ON_DEMAND_BUNDLES` уехали в новый `@deepseek-ai/dsh-official-bundles`; +`requiredStartupEntryIds` (`tool-executor-native/ptc`) | `v22:packages/boot/app-boot/src/index.ts:33-84,966-969`; `v22:packages/util/official-bundles/src/bundles.ts` | NONE для MyWork / BREAKS для embedders |
| 8 | `sessionController` крупно переработан (88 файлов, +6124/−2334): новые state/history/web-controller; методы MyWork живы, формы ответов требуют проверки | `git diff --stat v21..v22 -- packages/api/session-controller`; MyWork `dsh-session.ts:695-1128` | CHANGES-SEMANTICS [G] проверить |
| 9 | `tokenMeter` `src/types.ts` не менялся — структурное зеркало `measure()` в `budget-meter.ts` стабильно | `git diff --stat v21..v22 -- packages/llm/token-meter` (types.ts пуст) | NONE |
| 10 | `webServer` route `{kind,path,handler}` сохранён, добавлен `{kind,path,resource}`; `connection.requestRejection` сигнатура та же | `v22:packages/host/webserver/src/index.ts:52,68,675`; `v22:packages/client/connection/src/rpc.ts:233` | NONE / OPPORTUNITY |
| 11 | Schedule переписан: Host-wide `schedule_create/list/view/edit`, RRULE, session-bound update/delete удалены, subagent-refusal | `v22:docs/upgrade-guide/v0.2.2-alpha.2/schedule-agent-tools/guide.md:10-24`; `schedule-remote-host-tasks` | NONE для MyWork (свой scheduler), [R] пресеты |
| 12 | Subagent: +6046/−3486; имена вместо id (`send_message({agent})`), `list_agents {name,status,description}`, catalog payload **v3** (старые релизы отвергают), `interrupt:false` в shipped presets | `v22:docs/upgrade-guide/v0.2.2-alpha.3/subagent-names/guide.md:10-34`; `subagent-interrupt-default` | CHANGES-SEMANTICS [R] |
| 13 | `packages/team` — новый пакет (`ctx.agentTeams`, `team_task_*`, `blockedBy`/`writeScopes`/CAS); goal/plan/todo/workflow — небольшие аддитивные изменения | `v22:packages/team/agent-team/src/index.ts:28,61`; отсутствует в `v21:packages/team` | OPPORTUNITY |
| 14 | Client: boot-аудит валит старт только по 7 обязательным entry (прочие — `console.warn`) ⇒ тихая деградация клиентской половины; 8 встроенных локалей (en-фолбэк для de/fr/…); слоты/`defineStore`/тема совместимы; `hoc`-слот и `resource`-маршруты — OPPORTUNITY | `v22:packages/client/web/src/boot-client.ts:25-33,126-133`; `v22:packages/client/ui-slots/src/index.ts:101`; `v22:packages/client/ui-sidebar/src/client/contract/slots.ts:26` | CHANGES-SEMANTICS / OPPORTUNITY |
| 15 | Persistence: формат не мигрирует (8 same-version деклараций), но rollback ограничен catalog v3/`team/mode`/`ownerName`; `runtime-context`-обёртки и `archive-worktrees` — проверить парсеры/worktree-adapter | `v22:docs/persistence-changes/2026-11-02-subagent-catalog-names.md`; `…/2026-11-02-team-task-owner-names.md`; `docs/upgrade-guide/v0.2.2-rc.1/{runtime-context-reminders,archive-worktrees}` | NONE/[R] |

## Итоговая рекомендация (кратко)

[P] Цель — **0.2.2-rc.5**; в обоих манифестах `engines.dsh: "^0.2.2-rc.5"` (top-level) + peer `@deepseek-ai/dsh: "^0.2.2-rc.5"`; без exemptions; переписать `scripts/verify-dsh-compatibility.mjs` на проверку диапазона/реального рантайма; обязательный typecheck+smoke против 0.2.2-rc.5 до cutover. Подробности и альтернативы — `REPORT.md` §5.
