# 03 — Cordis plugin API, boot/preset, Loader и config-schema

Теги: `v21` = `analysis-dsh-v0.2.1-rc.5`, `v22` = `analysis-dsh-v0.2.2-rc.5`. Уровни: [C] код/док тега, [R] риск, [G] пробел, [P] предложение, [H] историческое.

## 1. Версии ядра Cordis и загрузчика — CHANGES-SEMANTICS

- [C] `vendor/*`: **cordis 4.0.5 → 4.1.0**, cosmokit 1.9.0, group 1.1.0, hmr 1.1.0, include 1.0.10 → **1.1.0**, loader 1.0.6 → **1.1.0**, logger-console 1.1.0, schemastery 3.19.0, timer 1.2.0. Анкор: `git log --oneline v21..v22 -- vendor/*` → `60d811de43 release(vendor): cordis 4.1.0, …`.
- [C] Диф vendor (21 файл, +1417/−482): `vendor/cordis/src/{context,events,fiber,logger,reflect,utils}.ts`, `vendor/loader/src/{index,resolve}.ts` + `config/{entry,group,isolate,tree}.ts`, `vendor/include/src/{index,journal,patch}.ts`.
- [R] MyWork собирается против `@deepseek-ai/cordis 4.0.5` (`packages/controller/package.json:37`) при peer `^4.0.2` (`:33`) — диапазон 4.1.0 **удовлетворяет** peer, но typecheck/сборку нужно вести против 4.1.0 (или минимум прогнать typecheck на 4.1.0), иначе расхождение типов `Context/Service/Fiber` проявится только в рантайме/на живом профиле. [P] поднять devDep до 4.1.0 и прогнать `pnpm run check`.
- [C] Гайд `cordis-loader-entry-trees` (v0.2.2-alpha.2) фиксирует upstream-семантику Loader 1.0.0-rc.8 / Include 1.1.1; вендор в монорепо перемаркирован как 1.1.0 — [G] расхождение номеров не влияет на правила, но при сверке upstream ссылаться на семантику гайда.

## 2. Loader / Include / entry trees — BREAKS для кода, работающего с композицией

- [C] `EntryTree.write()` удалён → подклассы реализуют `commit(change: EntryChange)` (create/update/move/removal/явный Fiber save синхронно; in-memory — no-op).
- [C] `applyEntryPatches(data, patches, warn)` **всегда** возвращает клоны (и без patches, и inserted rows) — мутировать input через result больше нельзя.
- [C] Include пишет изменения через **journal**, сверяемый с файлом; ручные правки файла побеждают по конфликтующим полям и логируются; изменения patch-owned полей и inserted rows обновляют patches родителя; `flush()` ждёт записи; `refresh()`/`stop()` возвращают тот же результат.
- [C] Include пишет generated ids обратно в файл; изменения rows из patches (включая bundle rows) обновляют patches родителя, а не included-файл. Для корневого Include профиля `dsh` parent — in-memory Loader: изменения (например, `disabled:true` bundle-row) **больше не переживают рестарт** (раньше весь patched tree писался в `cordis.yml`).
- Влияние на MyWork: собственных `EntryTree`/`applyEntryPatches`-вызовов нет [C: grep по packages/scripts]; но **профильные патчи MyWork и операторские правки** попадают под новую journal-семантику. Severity: CHANGES-SEMANTICS для операторских процедур, кода — NONE.
- [P] При подготовке cutover: перегенерировать `cordis.yml`/патчи (как и требовала прошлая миграция), не полагаться на self-disposal bundle rows.

## 3. app-boot: публичный API и старт — BREAKS для embedders, NONE для MyWork

- [C] Из `@deepseek-ai/dsh-app-boot` удалены экспорты `ON_DEMAND_BUNDLES`, `OFFICIAL_ON_DEMAND_CATALOG`, `DEFAULT_PROFILE_BUNDLES`, `OPTIONAL_BUNDLES`, `PROFILE_TEMPLATES`, `type ProfileTemplate` — переехали в новый `@deepseek-ai/dsh-official-bundles` (`packages/util/official-bundles/src/{bundles,catalog.generated,plugin-manager}.ts`). Анкор diff: `v22:packages/boot/app-boot/src/index.ts` (удалённые export-блоки, :33-84), импорт в `apps/cli/src/plugin.ts:4-5`.
- [C] `requiredStartupEntryIds` расширен: добавлены `tool-executor-native`, `tool-executor-ptc` (`v22:packages/boot/app-boot/src/index.ts:966-969`). Если MyWork когда-либо запускает собственный минимальный composition (sdk-minimal-like), эти row обязательны; при композиции поверх `web-app` они уже есть.
- [C] Новый `StartupError.composition: StartupCompositionDiagnostic` — bounded snapshot плагинов/сервисов до teardown (≤256 row, состояния `disabled/active/pending/failed/...`, missing services с visibility same/other-scope), `captureStartupComposition()` (`v22:packages/boot/app-boot/src/startup-diagnostics.ts:1-131`). **OPPORTUNITY** для диагностики MyWork-профилей; влияния на API — NONE.
- [C] `assertBundlePlatform`/`UnsupportedBundlePlatformError` — новое `dsh.bundle.platforms` (см. 02).
- [C] `recompose` (index.ts:362-440) изменён: предыдущие fibers теперь ожидаются напрямую, ошибки предыдущих принимаются только как диагностика; при `Fiber.update` group-rows ретраятся только те, чей Group не обновил data. Внутренняя семантика — [R] только если MyWork делает HMR/сам рекомпозицию (не делает).
- [C] `.env` home-layer: добавлены `DEEPSEEK_BASE_URL`, `DEEPSEEK_SEARCH_BASE_URL` (точное написание) — NONE для MyWork.

## 4. Preset / skills / config-schema

- [C] `packages/preset/agent-preset`: 60 файлов, +705/−219; creator-mode skill-набор переписан — 4 skill'а (`cordis-plugin-development`, `editing-cordis-compositions`, `cordis-composition-reference`, `agent-experience`) заменены одним `dsh-doc` + `dsh-doc-writing`; references/templates переехали в `skills/dsh-doc/references/*` (гайд `v0.2.2-rc.1/dsh-doc-skill`). MyWork на старые имена не ссылается [C: grep по packages/apps/scripts/.dsh] — NONE; [P] для будущих агентских инструкций использовать новые имена.
- [C] `packages/preset/persona`, `packages/preset/agent-preset-registry` — +242/−32, изменение каталога пресетов; [G] детальный diff не разобран — проверить в W2, если MyWork ставит свои preset'ы.
- [C] Web-пресеты `packages/bundle/web-app/presets/*.patch.yml`: `standard` получает `fs-observation-policy disabled: true` + `applyPatch: true`; `ptc`/`cordis` — `applyPatch: false`; базовый `dsh-base` (headless/sdk/acp) — `apply_patch` включён (гайд `fs-observation-policy-default-off`). MyWork создаёт сессии с `agentPreset` (см. `dsh-session.ts` doc-block) — [R] проверить, на какие preset'ы он ссылается по имени и не меняет ли их содержимое поведение воркеров.
- [C] `tool-subagent-control` в базовом bundle и Web `standard/cordis/ptc` — `config.interrupt:false` (гайд `subagent-interrupt-default`). NONE для кода MyWork, [R] для политики профиля.

## 5. Что проверить/сделать (W2/W4)

1. [P] Поднять `@deepseek-ai/cordis` devDep до 4.1.0, прогнать typecheck/build; проверить `Context`/`Service`/`Fiber` типы на MyWork-адаптерах (`packages/controller/src/dsh-session.ts`, `index.ts`).
2. [P] Перегенерировать профильную композицию на 0.2.2-rc.5; убедиться, что bundle-rows MyWork не зависят от self-disposal/`write()`-путей.
3. [P] При желании — использовать `StartupCompositionDiagnostic` в диагностике MyWork.
4. [G] Полный diff `packages/preset/*` не разобран (только skills-часть и размеры); если план v0.4 меняет пресеты — отдельная задача.
