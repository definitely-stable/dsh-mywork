# 02 — Совместимость плагинов и admission-политика: 0.2.1-rc.5 → 0.2.2-rc.5

Теги: `analysis-dsh-v0.2.1-rc.5` = `b830ec950` (2026-10-29) → `analysis-dsh-v0.2.2-rc.5` = `9c2670d3` (2026-11-18). Сокращения: `v21:` / `v22:` = tag:path. Уровни: [C] код/док тега, [R] риск/вывод, [G] пробел, [P] предложение.

## 1. Главный факт: код admission не менялся, изменилась ВЕРСИЯ ХОСТА

- [C] `plugin-compatibility.ts`, `compatibility-preflight.ts`, `profile-compatibility.ts` **побайтно идентичны** в обоих тегах: `git diff --stat v21..v22 -- packages/boot/app-boot/src/plugin-compatibility.ts packages/boot/app-boot/src/compatibility-preflight.ts packages/boot/app-boot/src/profile-compatibility.ts` → пусто (размеры 6093 / 9933 байт в обоих).
- [C] Сравнение идёт с версией пакета `@deepseek-ai/dsh-app-boot`: `getDshRuntimeVersion()` читает свой `../package.json` — `v22:packages/boot/app-boot/src/plugin-compatibility.ts:44-53`. В `v22:packages/boot/app-boot/package.json` version = `0.2.2-rc.5`; `v21` = `0.2.1-rc.5`.
- [C] `satisfies(runtime, range)` = `semver.satisfies(runtime, range, { includePrerelease: true })`; пустой/невалидный диапазон не удовлетворяется (`v22:...plugin-compatibility.ts:55-74`).
- Поскольку код один, «что делает `evaluatePluginCompatibility` в 0.2.2» = **ровно то, что MyWork уже тестирует против 0.2.1-rc.5**; изменился только `runtimeVersion`, который в него приходит.

## 2. Точная семантика (по коду v22, идентична v21)

| Правило | Факт | Анкор |
|---|---|---|
| `engines.dsh` приоритетен | Если в манифесте есть top-level `engines.dsh`, он **решает один**, `peerDependencies` игнорируются | `v22:.../plugin-compatibility.ts:55-72` |
| Иначе peer-deps | Каждый peer `@deepseek-ai/dsh` и `@deepseek-ai/dsh-*` должен удовлетворяться; `workspace:^/~/*` в peer = текущая версия рантайма; `workspace:` в `engines.dsh` невалиден | `:55-84` |
| Exact vs range | Допускается любой semver-диапазон, включая точную версию и prerelease-диапазоны; exact `"0.2.1-rc.5"` НЕ удовлетворяет runtime `0.2.2-rc.5` | `:55-58` |
| Malformed манифест | Не-объект `engines`, не-строка `engines.dsh`, не-валидная runtime-версия ⇒ throw/refuse, не «молча допустить» | `:24-46, :95-101` |
| Refusal | Возвращает `{ name, version, runtimeVersion, requirements, exempted }`; warning: «Running it may cause crashes or data loss… exact-version exemption… `dsh plugin allow-version`» | `:87-108, :110-119` |
| Exemption | Только точная пара `name@version` → точный runtime; `exempted` снимает deny | `:87-104`; `profile-compatibility.ts` |
| Bundle vs row | Plugin-row проверяется в `prepareProfilePatches/Entries`; bundle — отдельно в `loadProfileDirectory`, несовместимый bundle **пропускается** и попадает в `skippedBundles` | `v22:packages/boot/app-boot/src/profile.ts:699`; `README.md:56` |
| Режим отказа | Не warning: обычная row становится detached `disabled: true`; native Include, достигающий denied-плагина, **пропускается целиком**; bundle не даёт ни одной row | `compatibility-preflight.ts:106-118`; `README.md:56` |
| Что НЕ покрыто | `ctx.plugin()` другого embedder-а; правки файлов в рантайме — только при следующей рекомпозиции/старте | `README.md:56` |

## 3. Что это значит для MyWork — BREAKS

- [C] MyWork сегодня: `packages/controller/package.json:19-30,32-34` — `dsh.bundle.patch`, `engines.dsh: "0.2.1-rc.5"`, `peerDependencies."@deepseek-ai/dsh": "0.2.1-rc.5"`; `packages/web/package.json:26,38-39,43-44` — то же.
- [C] На хосте 0.2.2-rc.5 `evaluatePluginCompatibility(manifest, {}, "0.2.2-rc.5")` вернёт `requirements: { "engines.dsh": "0.2.1-rc.5" }` ⇒ **оба bundle будут skipped при первом же старте профиля** (MyWork полностью отсутствует, это не деградация, а отсутствие). Ни `disabled`, ни warning-режима для bundle нет — только пропуск.
- [C] Это же подтверждает собственный гейт MyWork: `scripts/verify-dsh-compatibility.mjs:14-23` импортирует `evaluatePluginCompatibility` из checkout-а и ждёт отказ для `0.2.2-alpha.2` и др.; логика та же для `0.2.2-rc.5`.
- [C] Никакого «автоматического» upgrade не будет: MyWork — сторонний пакет, его версия не связана с версией DSH.
- [P] Исправление: поднять в обоих bundle `engines.dsh` и peer `@deepseek-ai/dsh` до диапазона, покрывающего 0.2.2-rc.5. Рекомендуемый: `^0.2.2-rc.5` (semver: `>=0.2.2-rc.5 <0.3.0`; включает финальный 0.2.2 и последующие 0.2.x, excludes 0.3). Альтернатива точного пина `0.2.2-rc.5` — только если сознательно повторяем политику «одна точная цель» и готовы править манифест на каждый бамп. `engines.dsh` должен быть **только** top-level (nested `dsh.engines` больше не читается — guide `v0.2.1-alpha.3/plugin-engines-dsh`, уже в таргете).
- [P] Затем обновить `scripts/verify-dsh-compatibility.mjs`: проверять не exact-строку, а совместимость с рантаймом 0.2.2-rc.5 (и отказ для старых версий), иначе гейт сам станет ложным.

## 4. Остальное в admission-слое (0.2.2)

| Изменение | Влияние на MyWork | Severity | Анкор |
|---|---|---|---|
| Новое поле `dsh.bundle.platforms` (node platform names / `wsl`); malformed или несовпадение ⇒ `UnsupportedBundlePlatformError` до композиции | нет (MyWork не задаёт поле); опция для будущего windows-only поведения | NONE/OPPORTUNITY | `v22:packages/boot/app-boot/src/bundle-platform.ts:1-47` |
| `PROFILE_TEMPLATES`, `DEFAULT_PROFILE_BUNDLES`, `OPTIONAL_BUNDLES`, `ON_DEMAND_BUNDLES`, `RETIRED_BUNDLES` вывезены из app-boot в новый пакет `@deepseek-ai/dsh-official-bundles` | MyWork не импортирует app-boot [C: grep по `@deepseek-ai/*`] | NONE | `v22:packages/util/official-bundles/src/bundles.ts`; `apps/cli/src/plugin.ts:4-5` |
| plugin-manager API: `BundleInfo.updatable` → `BundleInfo.update: 'registry'|'git'|undefined`; `ManagementError` +`unexpected-package`; новые `bundle-detail/diagnostic/git-transport/versions` | MyWork не потребляет `pluginManager` [C: grep] — влияет на операторский UX/`dsh plugin`, не на плагин | NONE | `v22:docs/upgrade-guide/v0.2.2-rc.1/plugin-update-method/guide.md` |
| CLI: новый `apps/cli/src/installed-bin.ts`; `DSH_USER_AGENT_SUFFIX=dsh-profile/<profile>`; в home `.env` разрешены `DEEPSEEK_BASE_URL`/`DEEPSEEK_SEARCH_BASE_URL` | NONE для MyWork; полезно знать при диагностике | NONE | `v22:apps/cli/src/installed-bin.ts:1-28`; `apps/cli/src/profile-boot.ts:263-285` |
| Node floor DSH: `^22.19.0 || >=24.0.0` → `>=24.9.0` (root `package.json`, apps/cli) | MyWork сам требует `^24.22.1` [C] и держит лишь негативную Node-22 CI-джобу (`ci.yml:88-116`) — сборка/запуск таргета 0.2.2 должны идти только на Node ≥24.9.0; production-матрица не ломается | CHANGES-SEMANTICS (низкий) | `v22:package.json` engines; `apps/cli/package.json` engines |
| Zod закреплён ровно `4.6.6`; TS `^6.0.3`, pnpm 11.28.5 | NONE для MyWork (свой toolchain), но влияет на сборку DSH-таргета | NONE | `v22:package.json` devDependencies |

## 5. Ответ для решения о версии/политике

1. [C] Пин `0.2.1-rc.5` **несовместим** с 0.2.2-rc.5 по собственному admission-коду платформы (и по коду MyWork), независимо от рантайм-поведения.
2. [P] Целевая версия: **0.2.2-rc.5** (npm `next`, текущий release, 2026-11-18). `0.2.2-rc.1` (npm `latest`, 2026-11-04) устарел на 4 rc-волны и не содержит schedule/subagent/projection-фиксов, на которые опирается план исправлений.
3. [P] Политика совместимости: **диапазон** `^0.2.2-rc.5` в `engines.dsh` (top-level) + тот же диапазон в peer `@deepseek-ai/dsh`; никаких nested `dsh.engines`; никаких version-exemptions (сохраняет правило миграционного ledger «No version exemptions»). Exact-пин допустим только как временный шаг.
4. [G] Остаётся проверить в рантайме: реальный старт профиля с обновлёнными манифестами на 0.2.2-rc.5, `--dump-config`, отсутствие `skippedBundles`, и что `verify-dsh-compatibility.mjs` переписан под новую семантику (гейт W2).
