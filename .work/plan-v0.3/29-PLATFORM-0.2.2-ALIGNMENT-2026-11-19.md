# 29 — Корректировка MyWork под DSH 0.2.2-rc.5 и экосистему аналогов, 2026-11-19

**Goal:** привести MyWork из состояния «исходники и установленные бандлы целят устаревший DSH `0.2.1-rc.5`, живой GUI работает на `0.2.0-rc.2` и молча не монтирует controller» в состояние «цель — актуальный DSH `0.2.2-rc.5`, совместимость и деградация доказуемы гейтами, staging собран и принят, cutover выполнен с откатом, экосистемные заимствования ограничены явными решениями», не выдавая это за закрытие Stage 5. _(историческое состояние на 2026-11-19; неактуально после P-02/P-03 — актуальная цель в 02-PLATFORM-DELTA-0.2.2-rc.5.md)_

**Spec:** [24-STAGE5-CONTINUATION §1.1/§11](24-STAGE5-CONTINUATION-2026-11-02.md), [28-FULL-T09](28-FULL-T09-2026-11-08.md), [02-PLATFORM-DELTA-0.2.1-rc.5](02-PLATFORM-DELTA-0.2.1-rc.5.md), [migration-ledger](../reports/dsh-migration-2026-10-31.md); платформенные теги `dsh-v0.2.1-rc.5` = `b830ec950`, `dsh-v0.2.2-rc.5` = `9c2670d3` (fetched as `analysis-dsh-v0.2.1-rc.5` / `analysis-dsh-v0.2.2-rc.5`); npm dist-tags `next`=`0.2.2-rc.5`, `latest`=`0.2.2-rc.1`. _(историческое состояние на 2026-11-19; неактуально после P-02/P-03 — актуальная цель в 02-PLATFORM-DELTA-0.2.2-rc.5.md)_
**Evidence base:** [W1 platform delta](../analysis/2026-11-19/platform-delta/REPORT.md), [W2 implementation audit](../analysis/2026-11-19/implementation-audit/REPORT.md), [W3 ecosystem](../analysis/2026-11-19/ecosystem/REPORT.md); карта — [analysis INDEX](../analysis/2026-11-19/INDEX.md).
**База:** ветка `stage5/board-surface`, HEAD `e990018` (docs-коммит поверх зелёной границы `67f1c23`, gate 2630/2630); tracked tree чистый, untracked — `.claude/` владельца и evidence-каталоги.
**Дата:** 2026-11-19 (Asia/Yekaterinburg). **Статус:** план коррекции, `READY_FOR_REVIEW`; самостоятельная приёмка не выдаётся, приёмка принадлежит владельцу. Продуктовый код этим документом не менялся.
**Независимое ревью:** W5 [REVIEW.md](../analysis/2026-11-19/verification/REVIEW.md) — **PASS WITH FINDINGS** (4 MAJOR / 11 MINOR / 3 NIT, BLOCKER нет); W6 delta: F-01…F-18 подтверждены как учтённые, остаточные R-01…R-07 внесены в этой редакции — см. `verification/REVIEW.md` §6.
**Уровни:** `[C]` подтверждено кодом/прогоном, `[G]` пробел, `[R]` риск, `[P]` предложение/не проверено в рантайме, `[H]` историческое.

---

## 1. Резюме решения

1. **Цель — DSH `0.2.2-rc.5`** (tag `9c2670d3`, npm `next`, 2026-11-18), а не `latest`=`0.2.2-rc.1` (отстаёт на 4 rc-волны и не содержит фиксов schedule/subagent/projection, на которые опираются изменения 0.2.2). [C: W1 §5]
2. **Текущая цель MyWork `0.2.1-rc.5` на 0.2.2 не деградирует, а исчезает**: оба бандла пиннят `engines.dsh` точной строкой, admission 0.2.2 вернёт отказ, и `controller`/`web` попадут в `skippedBundles` без единой row. [C: W1 §0/§2, `v22:packages/boot/app-boot/src/plugin-compatibility.ts:55-72`, `profile.ts:699`] _(историческое состояние на 2026-11-19; неактуально после P-02/P-03 — актуальная цель в 02-PLATFORM-DELTA-0.2.2-rc.5.md)_
3. **Живой GUI сейчас не является работающим MyWork**: рантайм — `0.2.0-rc.2` из рабочего checkout'а, установленный controller (07.11, exact-пин `0.2.1-rc.5`) отвергнут старым admission'ом (он читает только peer), установленный web (17.10, range) допущен; итог — «клиент есть, host-половины нет». Данные MyWork не обновлялись с 07.11; cutover никогда не выполнялся; live-профиль дрейфанул от registry 02.11. [C/R: W2 02-runtime-deployment §1–§2]
4. **Коррекция = не «бамп версии», а кампания из пяти шагов**: (M0) единый источник цели и честные гейты; (M1) совместимость и рантайм-конформность на точном tag; (M2) staging-профиль 0.2.2 и его приёмка; (M3) cutover `0.2.0-rc.2 → 0.2.2-rc.5` с откатом; (M4) ограниченные экосистемные заимствования; архитектурные adoption-решения — отдельными ADR после M3. Остаточный backlog Stage 5 продолжается после, с triage (§10), а не растворяется в миграции.
5. **Рекомендуемая политика совместимости**: `engines.dsh: "^0.2.2-rc.5"` (top-level) и тот же диапазон в peer `@deepseek-ai/dsh` — диапазон допускает `0.2.2` final и последующие `0.2.x`, но не более старые rc и не `0.3`. Exact-пин сохраняется только как временный шаг и как CLI-пин в CI/staging. Ранее принятое «target-only, exact» этим пересматривается — решение владельца D-02. [C/P: W1 §2/§5]
6. **Первый инженерный приоритет** — не код MyWork (единственный source-level BREAK — версии в манифестах), а **гейты, которые не умеют поймать именно этот дефект**: `verify-dsh-build`/`verify-dsh-compatibility` — сироты (их не вызывает ни npm script, ни CI, ни тест), citation-гейт самореферентен без `--dsh-checkout`, CI-пин CLI не проверяется тестом, `engines.dsh` не читается старым хостом — «preflight passed» может означать «молча пропущен». [C: W2 sub-06; W1 §2]

**Требуются решения владельца до исполнения:** D-01 (цель/канал), D-02 (политика exact vs диапазон), D-03 (путь cutover), D-04 (объём обновления сторонних плагинов профиля), D-05 (уровни adoption), D-06 (Node/CI), D-07 (план-корпус и нумерация), D-08 (версионирование и дистрибуция MyWork), D-09 (бюджет и окно cutover), D-10 (судьба 17 текстовых дефектов плана). §5.

**Первые три действия (сегодня, без cutover):**
1. `P-01…P-03`: единый `scripts/dsh-target.mjs`, поднять манифесты до `^0.2.2-rc.5`, переписать и **подключить** оба verify-гейта; мутационно доказать, что старый пин краснит.
2. `P-09`: поднять отдельный checkout точного tag `9c2670d3` и собрать DSH 0.2.2 (метод ledger'а миграции) — источник для всех runtime-доказательств; рабочий launcher не трогать.
3. `P-11`: прогнать host-contract конформность (sessionController/agents/commands/tokenMeter/webServer) на точном 0.2.2, до любых изменений кода MyWork.

---

## 2. Факт-база на 2026-11-19

### 2.1 Версионная матрица

| Слой | Значение | Доказательство |
|---|---|---|
| Живой хост | DSH `0.2.0-rc.2` = `639ed01539`, запущен из `C:\Reposit\deepseek-harness\deepseek-harness`, PID 37604, старт 19.11 01:55, Node v26.13.0 | W2 02 §1–§2; `apps/cli/package.json` |
| Живой профиль | `C:\Users\Dmitry\.dsh\profiles\web`, 15 бандлов, `patchReload: live` | `profiles/web/package.json`, `cordis.yml` |
| Установленный controller | 0.1.0, `engines.dsh`/peer ровно `0.2.1-rc.5`, mtime 07.11 | `profiles/web/node_modules/@dsh-mywork/controller/package.json` | _(историческое состояние на 2026-11-19; неактуально после P-02/P-03 — актуальная цель в 02-PLATFORM-DELTA-0.2.2-rc.5.md)_
| Установленный web | 0.1.0, старый range `>=0.1.7-rc.2 <0.3.0-0`, tarball 17.10 | там же; `.tmp/pack/dsh-mywork-web-0.1.0.tgz` | _(историческое состояние на 2026-11-19; диапазон выведен из употребления — актуальный SUPPORTED_RANGE в scripts/dsh-target.mjs / 02-PLATFORM-DELTA-0.2.2-rc.5.md)_
| Исходники MyWork | `engines.dsh`/peer ровно `0.2.1-rc.5`; Cordis devDep 4.0.5, peer ^4.0.2; Node `^24.22.1` | `packages/controller/package.json:19-37`, `packages/web/package.json:26-45` | _(историческое состояние на 2026-11-19; неактуально после P-02/P-03 — актуальная цель в 02-PLATFORM-DELTA-0.2.2-rc.5.md)_
| Staging | checkout `C:\Reposit\deepseek-harness\dsh-0.2.1-rc.5` @ `b830ec950`, staging-home `C:/DSH-Backups/migration-20261031-rc5`, `cutover:false` | W2 02 §2; `migration-registry.json` | _(историческое состояние на 2026-11-19; неактуально после P-02/P-03 — актуальная цель в 02-PLATFORM-DELTA-0.2.2-rc.5.md)_
| Целевой upstream | DSH `0.2.2-rc.5` = `9c2670d3bce5275e0d1610272958121af87787bb` (18.11), npm `next`; `latest`=`0.2.2-rc.1` (04.11) | npm dist-tags; fetched tag `analysis-dsh-v0.2.2-rc.5` |

### 2.2 Deployment truth (главная поправка к прежним отчётам)

- `[C]` Admission старого хоста читает **только** peer `@deepseek-ai/dsh*`; `engines.dsh` не читает. Установленный controller с peer ровно `0.2.1-rc.5` на `0.2.0-rc.2` **отвергается**; строки бандла выключаются preflight'ом, а на уровне bundle — молча пропускаются. Установленный web (старый range) допускается. Следствие: в живом GUI панель MyWork может грузиться, но host-сервис `myworkController` и маршруты `/api/mywork/v1/*` отсутствуют; state MyWork (`.dsh/dsh-mywork/state/*.sqlite`) не обновлялся с 07.11. [C/R: W2 02 §3; `v0.2.0-rc.2:packages/boot/app-boot/src/plugin-compatibility.ts`, `compatibility-preflight.ts:79-99`; косвенное подтверждение — mtime state и `storages/workspace.json` 19.11]
- `[C]` Прямая проба живого профиля (sub-02b): controller **тихо пропущен** — peer `0.2.1-rc.5` против runtime `0.2.0-rc.2`, exemptions (`compatibility.json`) нет, `profile.ts:674-682` кладёт его в `skippedBundles`, печать — только stderr (`profile.ts:118-122`), который не сохранён; web-бандл принят, но его host-половина — пустой `apply(){}`, своих маршрутов нет; `GET /api/mywork/v1/{board/snapshot,events,moves,leases}` → 401 от prefix-обработчика `connection` (`connection/src/index.ts:145-158`), а не JSON-конверт MyWork, и контроль `/api/nonexistent` даёт тот же 401 ⇒ exact-маршрутов MyWork нет. Остальные 13 бандлов профиля peer-совместимы. `[G]` Прямой строки skip нет (stderr потерян); определяющая проба — копия профиля + отдельный `DSH_HOME` и `dsh --profile web --dump-config` (на живом home нельзя: prepareProfile перезаписывает `cordis.yml`).
- `[C]` Packed tarball controller (SHA-512 содержимого `wIbUp…`; перепакован 19.11 в окне гейта, содержимое по SHA не изменилось) ≠ установленный controller (07.11, `eec9252e…`): lock профиля держит integrity, отличающуюся от текущего tarball'а; живой профиль дрейфанул от registry 02.11 (`manifestSha256`/`lockSha256` не совпадают). [W2 02 §2; W5 F-14d]
- `[C]` Cutover не выполнялся; staging-подготовка 02.11 валидировала **другой** набор плагинов, чем живой (live: web-all ^0.4.4, dsh-plugin ^1.4.13, dsh-context ^0.62.3, misakanet 2.40.0; staged: 0.4.12/2.2.5/0.78.2/2.50.1). Переносить staging «как есть» нельзя. [W2 02 §2/§5]

### 2.3 Состояние MyWork (не платформы)

- `[C]` Baseline **перепроверен 19.11 на HEAD `e990018`** под pinned Node 24.22.1. **Форма запуска (F-02):** в этом окружении `corepack` отсутствует на PATH, а первый `pnpm` на PATH — сломанный shim; фактический прогон — pinned `node.exe` + явный `…/pnpm.mjs` + `npm_execpath` + `TEMP/TMP` вне репозитория (W2 03-gates §1). Результат: полный канонический check **exit 0**; tests **2630/2630** (0 fail/skip/todo, ≈24 мин); typecheck 15/16 projects; build 15 пакетов; smoke 14/14; plan-citations PASS (`scope=full`, но цель всё ещё `0.2.1-rc.5`/`b830ec950`); ledgers PASS (56 карточек, 0 mismatches). Зелёный гейт доказывает старую цель, а не миграцию; историческая граница кампании 28 — 2630/2630 на `67f1c23`, fingerprint 553/553. [C: W2 03-gates]
- `[C]` Клиентская половина использует: `slots.inject/register` (seat `sidebar.panellist` + `main`), `@deepseek-ai/dsh-client-store` (`defineStore`), собственный SSE `/api/mywork/v1/events`, собственные ru/en словари; host-половина — структурные `ctx.get('sessionController'|'agents'|'commands'|'tokenMeter'|'llm'|'productTelemetry')`, `ctx.inject(['webServer','connection'])`, собственные SQLite/планировщик/team/evidence; платформенные `subagents/agentTeams/schedule/sessionProjections/typert` **не потребляются**. [C: W1 04; W2 01-api-surface]
- `[C]` Открыто после кампаний 25–28: **строго открыты 15** (T02/T03/T04, T11–T22), **частично открыты** T05 (остаток), T09 (пять границ), T10 (GUI published evidence/deep link); 30 открытых строк R-* (17 «отправлено» — текстовые дефекты плана, 1 «открыто», 12 «записано» с runtime-триггером). Stage 5 не закрыт. [C: W2 sub-04; 24 §1.1; 28 §20; W5 F-14e]

### 2.4 Карта доказательств

| Вопрос | Источник |
|---|---|
| Что изменилось в платформе и что ломает | [W1 REPORT](../analysis/2026-11-19/platform-delta/REPORT.md) + `01`…`07` там же; `sub-05`/`sub-07` |
| Что такое текущая реализация и где она на самом деле работает | [W2 REPORT](../analysis/2026-11-19/implementation-audit/REPORT.md) + `01-api-surface`, `02-runtime-deployment`, `03-gates`, `04-open-work`, `05-fragility-rank`, `sub-06-version-pins`, `sub-02b-live-mount-probe` |
| Аналоги, официальные примитивы, adoption matrix | [W3 REPORT](../analysis/2026-11-19/ecosystem/REPORT.md) + `01`…`05`, `sub-03-community`, `sub-04-ui-patterns` |
| История платформы до цели | [02-PLATFORM-DELTA-0.2.1-rc.5](02-PLATFORM-DELTA-0.2.1-rc.5.md), [migration ledger](../reports/dsh-migration-2026-10-31.md) |
| Независимая проверка плана | [W5 REVIEW](../analysis/2026-11-19/verification/REVIEW.md) — PASS WITH FINDINGS; [INDEX](../analysis/2026-11-19/verification/INDEX.md) |

---

## 3. Дельта 0.2.1-rc.5 → 0.2.2-rc.5: что это меняет

Метод: read-only git по двум тегам (`analysis-dsh-v0.2.1-rc.5` vs `analysis-dsh-v0.2.2-rc.5`), канонический источник — `docs/upgrade-guide` (101 новый `guide.md` = 48 wave-guides + 53 backfill в каталоги старых версий; W1 01 таблично учёл 48+14, остальной backfill — вне таблиц W1; всего 303 файла с переводами) и `docs/persistence-changes`; диапазон — 4 210 коммитов. Полная таблица — W1 §1; ниже — решение-релевантное.

### 3.1 BREAKS

| Факт | Последствие | Анкор |
|---|---|---|
| Admission-код не менялся, изменилась версия хоста; наш точный пин `engines.dsh: "0.2.1-rc.5"` не удовлетворяет `0.2.2-rc.5` | оба bundle MyWork → `skippedBundles`, плагин отсутствует целиком | `v22:packages/boot/app-boot/src/plugin-compatibility.ts:55-72,87-108`; `profile.ts:699`; W1 §2 |
| Node-floor DSH: `^22.19.0 || >=24.0.0` → `>=24.9.0` (фактически с 0.2.2-rc.1, commit `cfb65d3bb2`) | target собирать/запускать только на Node ≥24.9; DSH-приёмка — на pinned `24.22.1`; существующий **negative-control** job `node22-refusal` (`ci.yml:88-116`, проверяется `tests/peer-gate.test.mjs:60-61`) **сохраняется** — это доказательство отказа гейта, а не поддержка Node 22 | `v22:package.json` engines; W1 §0 п.5; W2 sub-06 §6 |
| Cordis 4.0.5→4.1.0, loader 1.0.6→1.1.0, include 1.0.10→1.1.0; `EntryTree.write()` удалён, `applyEntryPatches` клонирует, Include journal/`flush()`; self-disposal bundle-row не переживает рестарт | код MyWork не затронут (нет собственных EntryTree), но операторские процедуры/профильные патчи — затронуты; перегенерировать композицию, не полагаться на self-disposal | `v22:docs/upgrade-guide/v0.2.2-alpha.2/cordis-loader-entry-trees/guide.md`; W1 03 |
| Наш собственный compat-гейт зашит на `b830ec950`/`0.2.1-rc.5` и ждёт PASS ровно для 0.2.1-rc.5 | гейт ложно-зелёный для новой цели; его нужно переписать раньше кода | `scripts/verify-dsh-compatibility.mjs:12-21`; `scripts/verify-dsh-build.mjs:13-15,28`; `tests/dsh-target-version.test.mjs:8-9`; W2 sub-06 |

### 3.2 CHANGES-SEMANTICS (тихие изменения — ловить собственным preflight/тестами)

| Изменение | Влияние на MyWork | Анкор |
|---|---|---|
| Несовместимый bundle **молча** пропускается; несовместимая row становится `disabled:true` | «preflight PASS» ≠ «смонтировано»; нужен гейт на отсутствие `skippedBundles` и на активные row | W1 §2; W2 02 §3 |
| Web boot audit валит только 7 required entry, остальные — `console.warn` | падение клиентской половины MyWork станет тихим; нужен required-маркер/собственный boot self-check | `v22:packages/client/web/src/boot-client.ts:25,96,126-133`; W1 sub-05; W5 F-14b |
| Встроенных локалей 8 (`de,es,fr,ja,pt,ru,zh,en`); MyWork `staticTranslate`-фолбэк даёт en для de/fr/ja/es/pt, `ru` теперь нативный | проверить fallback-политику и не считать отсутствие локали ошибкой; `document.lang` может быть de/fr/… | W1 sub-05; `packages/web/src/client/locales.ts:879` |
| `sessionController` рефакторинг (+6124/−2334): формы ответов используемых методов построчно не сверены | обязательны typecheck + runtime-конформность (канонический список 14 швов — §6C; smoke покрывает 11 — P-11; источник — W2 01-api-surface §2) | `v22:packages/api/session-controller/**`; W1 04 → Выводы п.2; W5 F-14a/f |
| subagent: имена вместо id (`send_message({agent})`), `list_agents {name,status,description}`, `interrupt:false` в shipped presets, `reasoning_effort` требует provider+model | MyWork платформенные тулы не дергает, но модель в его сессиях — да; каталоги v3 не читаются старыми релизами | `v22:docs/upgrade-guide/v0.2.2-alpha.2|alpha.3/subagent-*`; W1 04, 06 |
| `archive-worktrees`: архивация сессии может удалить чистый checkout (`retainOnArchive` off by default) | проверить `worktree-adapter`/интегратор: не теряются ли worktree при archive; при необходимости `retainOnArchive` | `v22:docs/upgrade-guide/v0.2.2-rc.1/archive-worktrees`; W1 06 §3 |
| `runtime-context` записи обёрнуты в `<system-reminder>`; literal-матчи потребителей по тексту ломаются | проверить, нет ли в `dsh-session.ts`/memory literal-матчей контекста | W1 06 §3 |
| `fs-observation-policy` по умолчанию off; `apply_patch` в base/standard preset | поведение агентов в сессиях MyWork меняется (write/edit без prior read); отразить в политике воркера/ревью | `v22:docs/upgrade-guide/v0.2.2-alpha.2/fs-observation-policy-default-off`; W1 §1 |
| Платформенные tool-имена/сервисы изменились (schedule_edit вместо update/delete, Team/subagent-словарь, base монтирует goal/todo/team/subagent/workflow/jobs) | не строить промпты/пресеты MyWork на старых tool-именах; проверить дубли id/имён тулов и prompt-вклад | W1 04 → Выводы п.3; W1 sub-07 |
| Retired-бандлы `experimental-agent-team-profile` и `experimental-schedule-bundle` присутствуют в живом профиле | app-boot 0.2.2 вычистит их; функции придут из base/web-app; profile bundles/патчи надо привести в соответствие | `v22:packages/util/official-bundles/src/bundles.ts`; W3 REPORT §2 |

### 3.3 OPPORTUNITY (не брать в этой кампании, кроме явно вынесенного в M4)

`ctx.subagents` как транспорт исполнения (континуируемые дети, fork, провайдеры); `ctx.sessionProjections` вместо самодельного board-feed (changes[]/stateVersion); `ctx.typert` для typed RPC; `ctx.forge.merge({headSha})` для integrator (CAS по голове); `ctx.worktrees` для hosted-worktree; `ctx.sessionQuery` для диагностики; `present`/`workspaceChanges`; `pluginMarket` + `index.json` для дистрибуции; `webServer.register({resource})`, `require.asset()`, `hoc`-слот; `StartupError.composition`/`captureStartupComposition()`. Детали и размеры — [W3 REPORT §2](../analysis/2026-11-19/ecosystem/REPORT.md), [sub-07](../analysis/2026-11-19/platform-delta/sub-07-new-capabilities.md). **Tier 3 (архитектурные) — только ADR/спайки после M3 (§5 D-05).**

### 3.4 Подтверждённо НЕ изменилось

Admission-код (побайтно), `tokenMeter.measure` типы, `connection.requestRejection` сигнатура, `webServer` route `{kind,path,handler}`, client slots/seats/`defineStore`/`dsh.client`/`dsh.bundle.patch`/тема-токены (33), формат сессий (`SESSION_FORMAT_VERSION` не менялся; 8 новых persistence-change — `same-version`), `llm` catalog-методы, `agents.get`/`commands.execute` имена. [C: W1 §3]

### 3.5 Ограничение отката

`[R]` «Назад» после cutover ограничено: сессии с `subagent/catalog` payload v3, Team `ownerName`/`team/mode` старые релизы отвергают. Cutover — однонаправленный, со свежим снапшотом и остановленными писателями; rollback — только до момента, пока такие сессии не созданы. [W1 06 §4]

---

## 4. Экосистема: аналоги, официальные примитивы, что это меняет

Полный разбор и матрица — [W3 REPORT](../analysis/2026-11-19/ecosystem/REPORT.md); здесь — только то, что влияет на решения.

- **Аналоги (высокое пересечение):** официальный Agent Teams 0.2.2 — shared task DAG в session log дерева субагентов (CAS revision, `blockedBy`, advisory `writeScopes`, `maxTasks=256`), **без** attempts/lease, планировщика, независимого ревью, интеграции, аудита и кросс-процессной координации. `[C]` Публичные: `@linxin666/dsh-client-ui-task-board` (127k dl/mo, UI-лидер, 5 статусов + freeze/handover), `shengsheng90/DSH-taskboard` (SQLite, submit-only review-гейт, 328★), `miuzel/dsh-graph` (attempts + доска, 26★), `tt-wang/dsh-agent-swarm` (граф→worktree→non-author acceptance), `Jarad-z/dsh-goalmesh` (attempt-fenced child-scoped leases, replay), `hunmer/dsh-team-control` (DAG-диспатч, SSE). `[P]` по README/каталогу.
- **Ниша частично занята прототипами, но не принятым продуктом:** публично нет durable-продукта с адопцией и полным pipeline «attempts + независимый review + integrator + audit»; каталог awesome-dsh-plugin (де-факто реестр, 11 949 плагинов, 23 категории) содержит 3 записи про Beads при 66 досках и 127 оркестраторах, а ближайшие аналоги — прототипы/узкие вертикали. Позиционирование MyWork — durable execution engine с доказательностью, не канбан. `[C]/[P: W3, пересмотрено после sub-03]`
- **Официальные примитивы вместо своих кусков:** `ctx.subagents` (~50% пересечения с execution), `sessionProjections` (~40% с board feed), `forge.merge` (~45% с integrator), `worktrees` (~55% с worktree-adapter), `typert`, `sessionQuery`, `pluginMarket`. Но: официального memory-пакета нет; `auto-review` — per-tool-call authorization, не ревью; `jobs` процесс-локален; `schedule` — календарь, не планировщик; Team-доска не переживает сессии. `[C]`
- **Заимствовать (паттерны, не код):** fault-isolating shell/degraded route, revisioned snapshot + SSE resync, permission-confirm, freeze/handover/claim-provenance, CAS+типизированные ошибки, submit-only граница worker≠reviewer, non-resettable ceilings, failure_mode/dependency_failure политики, apply-guard, host-error→класс→retry, semantic DOM attributes для скинов. `[R]`
- **Меры против дублирования maintenance:** не строить roster/mailbox/messaging (платформа), один remote-путь и один marketplace, локализация — одна; не зависеть от внутренностей linxin; дистрибуция — официальный plugin-market index. См. W3 §4.

---

## 5. Решения

Каждое решение — варианты, рекомендация, доказательства; окончательный выбор — владелец. Инженерные решения (E-*) принимаются Lead'ом кампании и фиксируются в REPORT.

### Owner decisions

| ID | Вопрос | Варианты | Рекомендация + основания |
|---|---|---|---|
| **D-01** | Целевая версия/канал | A `0.2.2-rc.5` (next); B `0.2.2-rc.1` (latest); C ждать `0.2.3`/final | **A.** Текущий release; B отстаёт на 4 rc-волны (schedule/subagent/projection фиксы); C блокирует коррекцию на неопределённый срок. `[C: W1 §5]` |
| **D-02** | Политика совместимости | A `engines.dsh: "^0.2.2-rc.5"` (диапазон); B exact-пин `0.2.2-rc.5`; C `>=0.2.2-rc.1 <0.3.0-0` (шире) | **A.** Диапазон проходит admission без exemptions и переживает `0.2.2` final; **с `includePrerelease:true` он допускает и prerelease будущих миноров (проверено: `0.2.3-rc.1`)** — это admitted-untested, поэтому E-03 и P-10 обязательны: при появлении нового тега compat-гейт перезапускается (R-2). B требует правки на каждый rc, и `0.2.2` final формально несовместим; C впускает непроверенные rc. Exact — только CLI-пин CI/staging и окно «один tag проверен». Пересматривает прежнее «target-only» — зафиксировать решением. `[C: W1 §2/§5; W5 F-06/F-07]` |
| **D-03** | Путь cutover | A новый staging `0.2.2-rc.5` → прямой cutover с `0.2.0-rc.2`; B сначала cutover на `0.2.1-rc.5`, потом upgrade; C отложить cutover | **A.** Staging `0.2.1` никогда не был принят и уже устарел; B — двойная работа и двойной риск; C оставляет продукт нефункционирующим. Методика ledger'а переиспользуется целиком. `[C: W2 02 §5; migration ledger]` |
| **D-04** | Объём обновления сторонних плагинов профиля | A обновить все до 0.2.2-совместимых версий, удалить retired/orphan; B минимально (только бандлы MyWork), остальные оставить; C отключить всё необязательное | **A — условно, при подтверждённом инвентаре P-17.** Наличие 0.2.2-совместимых версий всех бандлов сейчас не доказано; для плагина без совместимой версии — список владельцу «удалить/оставить отключённым», без exemptions. Учесть: linxin-семейство неактивно с 17.10; 7 orphan-строк патча; retired-бандлы. `[C: W2 02; W3 §2]` |
| **D-05** | Уровни adoption экосистемы | Tier1 (гейты/совместимость) — обязателен; Tier2 (малые заимствования) — в кампании; Tier3 (subagents/sessionProjections/typert/forge/worktrees/team-run) — спайки+ADR | **Tier1+Tier2 сейчас, Tier3 — только ADR/спайки после M3.** Tier3 меняет архитектуру и не должен смешиваться с миграцией. `[R: W3 §5]` |
| **D-06** | Node/CI | A приёмка DSH на Node `24.22.1`, negative-control job `node22-refusal` сохранить; B Node-22 как поддерживаемая линия (отвергнуто); C системный Node 26.13.0 (требует снятия runtime-политики — отдельное решение владельца) | **A.** DSH 0.2.2 требует ≥24.9; MyWork `engines.node: ^24.22.1`; job `node22-refusal` — негативный контроль peer-гейта, его удаление ослабит доказательность и сломает `tests/peer-gate.test.mjs:60-61`. Node **живого launcher после cutover** — отдельный провижининг/решение (P-23, F-04/R-12). `[C: W1 §1; W2 sub-06 §6]` |
| **D-07** | План-корпус | A новый campaign-план 29 + `02-PLATFORM-DELTA-0.2.2-rc.5.md` в plan-v0.3; B форк plan-v0.4 | **A** для этой кампании; форк v0.4 — отдельным решением после M3 (когда backlog Stage5 пересобран). Avoid dual-bookkeeping в migration window. |
| **D-08** | Версия/дистрибуция MyWork | A выпустить 0.2.0 (breaking compat) + plugin-market index; B 0.1.1 и без публикации; C без бампа | **A** по версии (смена цели = minor), публикация в plugin-market — после M3 и отдельным решением владельца. `[R]` |
| **D-09** | Бюджет/окно cutover | см. §9 | **Оценка P:** M0–M1 5–8 инж. дней; M2 5–10; M3 2–3 + окно простоя; M4 3–5; спайки 3–5; итого ~20–30 дней с review, без остатка Stage5. Cutover — только по разрешению владельца и после M2-gate. |
| **D-10** | 17 текстовых дефектов плана (R-* «отправлено») | A закрыть/пометить историческими; B переписать; C игнорировать | **A** для не влияющих на эту кампанию; влияющие (R-04/R-06/R-08/R-21/R-22-класс) **исправляются в P-33** (triage), P-34 только проверяет. Учесть урок R-06 (недоверять `corepack pnpm run <script>`, F-02). Иначе новый план наследует противоречия. `[C: W2 sub-04 §2]` |

### Инженерные решения (E-*)

| ID | Решение | Основание |
|---|---|---|
| **E-01** | Единый источник цели — `scripts/dsh-target.mjs`; манифесты/тесты/CI/README/citation-гейт импортируют/проверяют его, дублирование строк запрещено | W2 sub-06: 24 сайта в 12 файлах, все exact-string |
| **E-02** | `verify-dsh-build`/`verify-dsh-compatibility` подключаются npm-скриптами и CI-шагами, иначе считаются удалёнными; мутационный контроль обязателен | W2 sub-06: скрипты-сироты |
| **E-03** | Собственный preflight на mount: проверять фактический host-version и обязательные сервисы; для версии в диапазоне, но вне `TESTED_VERSIONS` — **обязательный структурный лог** (doctor/diagnostic), не только console-warn; для несовместимой версии — typed отказ (fail-closed); для web — required-маркер или capability-probe (F-07) | W1 §2; sub-05 boot-audit; W5 F-07 |
| **E-04** | Никаких version-exemptions MyWork; «работает локально» не заменяет mounted/no-skipped доказательство | migration ledger ruling; W1 §2 |
| **E-05** | Staging/cutover артефакты — по методике migration-ledger (отдельный checkout exact SHA, captured stderr, `migration-registry.json`, rollback данные) | migration ledger |

---

## 6. Корректировки MyWork по подсистемам

### A. Манифесты и цель
- `packages/controller/package.json:28-34` и `packages/web/package.json:38-44`: `engines.dsh`/peer → `^0.2.2-rc.5`, top-level только (nested `dsh.engines` не читается); `@deepseek-ai/cordis` devDep 4.0.5→4.1.0, peer ^4.0.2→^4.1.0; Node-floor не меняется (^24.22.1).
- Версия пакетов: 0.1.0 → 0.2.0 (D-08), CHANGELOG-запись.

### B. Гейты и тесты (главный source-level риск)
- `scripts/verify-dsh-compatibility.mjs` — переписать с exact-констант на цель из `dsh-target.mjs`: обязательный `--dsh-checkout`, проверка SHA тега и версии, матрица вердиктов (**refused**: существующие negative controls + `0.3.0`; **accepted-tested**: `0.2.2-rc.5`; **accepted-untested** перечислять явно), импорт `evaluatePluginCompatibility` из checkout.
- `scripts/verify-dsh-build.mjs` — SHA/version из констант; preflight staging.
- `scripts/verify-profile.mjs` — **уже** упаковывает оба бандла, ставит их в изолированный `sdk-minimal`, проверяет обе row в `--dump-config`, boot MOUNT/STOP и `INACTIVE_MARKERS` (исходник :202-269). Реальные пробелы (F-05): в маркерах нет `skipping profile bundle`, нет проверки `disabled`-row, live-профиль на 0.2.2 не прогоняется. Расширять только эти пункты, не переписывая существующую логику.
- `scripts/check-plan-citations.mjs` — цель и positive controls из констант; новый `02-PLATFORM-DELTA-0.2.2-rc.5.md` как источник; исторические документы не переписываются; добавить `--dsh-checkout` в CI.
- Тесты, зашитые на строку: `tests/dsh-target-version.test.mjs:8-9`, `tests/peer-gate.test.mjs:74`, `tests/ui-package.test.mjs:160` — импортировать константы и проверять enforcement (CI-пин, package.json scripts, наличие вызовов verify-гейтов).
- CI: CLI-пин → `@deepseek-ai/dsh@0.2.2-rc.5` с шагом проверки против `dsh-target.mjs`; **negative-control** `node22-refusal` сохранить (не удалять, D-06); добавить шаги verify-гейтов.

### C. Host/runtime-конформность (код MyWork)
`[C]` source-level BREAK один — версии. Остальное — контрактная конформность **14 швов** (канонический список; источник — W2 01-api-surface §2): `sessionController.{inspect,resolveAgent,create,list,follow,prompt,cancel,selectModel}`, `agents.get`, `commands.execute('/permission')`, `sessions.get?`, `tokenMeter.measure`, `llm.{listProviders,listModels,resolveModelInfo}`, `tools.register` (host-tool `mywork_review_verdict`), `webServer` route + `connection.requestRejection`, `productTelemetry`, client `slots` и `locale`; плюс value-импорт `@deepseek-ai/dsh-client-store` и module-loader `window.__ModuleLoader__`. (`dsh-home-paths`/`host-product-telemetry-otel` — только **текстовые ссылки в комментариях**, не импорты: boundaries-allowlist — лишь `@deepseek-ai/cordis`, W5 F-15.) Проверить typecheck/build против Cordis 4.1.0 и прогнать smoke на точном 0.2.2 (P-11). Fail-soft (warn) заменить на диагностируемый отказ/лог. Риски-мишени: формы ответов `sessionController` после рефакторинга; literal-матчи `runtime-context`/team-событий; работа `worktree-adapter` при archive-worktrees; контракт `tools.register`.

### D. Client/web
- Required-маркер/self-check, чтобы отсутствие host-половины не было тихим (boot audit 0.2.2). **Способ проверить до реализации**: если платформа не даёт required-маркер клиентской half — собственный capability-probe в панели (fail-state вместо пустоты).
- i18n: 8 локалей; явная fallback-политика (ru нативный; прочие → en осознанно) и тест.
- Использовать `resource`-routes/`require.asset` только если понадобится (OPPORTUNITY, не в M0–M2); `hoc`-слот — отдельным решением.
- Паттерны-заимствования Tier2: fail-state map (`notMounted/degraded/unauthorized/forbidden/locked/timeout`) + retry, reconnecting-vs-error для SSE, apply-guard, semantic DOM attributes (W3 sub-04 COPY).

### E. Упаковка и профиль
- Пересобрать оба tarball'а от HEAD; пересчитать lock профиля; staged-инсталляция из P-18.
- Профиль: retired-бандлы убрать, 7 orphan-строк патча — удалить или вернуть владельцев, локализация — один путь (dsh-rus/locale-ru), один remote-путь; `cordis.yml` — только генерировать, не править руками; patch-файл — под journal-семантику Include.

### F. Документы
README:423 + status-блок (версия/диапазон/фактический deployment truth/cutover status), `02-PLATFORM-DELTA-0.2.2-rc.5.md`, план README pointer, `pnpm-workspace.yaml:9` (устаревший комментарий про range), campaign REPORT/evidence.

### G. Экосистемные заимствования (M4): W3-ID → tier → задача

| W3-ID | Tier | Задача / решение |
|---|---|---|
| A1 `ctx.subagents` | Tier3 | P-29 ADR (спайк, без включения по умолчанию) |
| A2 `sessionQuery` | Tier2 | P-27 |
| A3 Typert | Tier3 | P-30 ADR |
| A4 `present`/deliverables | Tier2 | P-25 (точечно, если нужно) |
| A5 official-bundles/preflight | Tier2 | P-03/P-25 (каталоги — при необходимости, без импорта в домен) |
| A6 plugin-market | Tier2 | P-26 |
| A7 `schedule` для напоминаний | вне объёма | не строить свой cron; обоснование — W3 §4 |
| A8 Agent Teams team-run | Tier3 | P-31 ADR + owner decision |
| A9 auto-review | вне объёма | это per-call approval, не review (W3 REPORT) |
| B1 revisioned snapshot/идемпотентность | Tier2 | P-28 (если ещё не покрыто) |
| B2 permission-confirm / B3 freeze-handover | Tier2 | P-28 + решение UI |
| B4 CAS+typed errors | сверка | P-25 (не менять без нужды) |
| B6 submit-only boundary | Tier2 | P-28/P-25 |
| C1–C10 KEEP-OWN, D1–D6 RETIRE | вне изменений ядра | D1 (retired bundles) — P-17; D2–D6 — политика/пост-M3 |

Критерий D-05 «малое заимствование» = не меняет контракты/схемы и ≤ S по размеру; всё остальное — Tier3-ADR.

---

## 7. План работ

Каждая задача — отдельный срез с закрытым scope, объявленными write scopes и evidence; чужой scope не редактируется; один writer на файл. При пересечении владение фиксировано: root `package.json` (scripts) — **P-03**, `pnpm-workspace.yaml` — **P-07**, `packages/controller/package.json` (engines/version) — **P-02**, Cordis devDep/peer в root+controller — **P-12**, `scripts/pack.mjs`/имена tarball'ов — **P-18**, `.github/workflows/ci.yml` — **P-04**, `README.md` — **P-06** (P-33 правит только §1.1/§16 через handoff P-06), `tests/scripts-pack-idempotent.test.mjs` — **P-02** (P-18 только читает), `tests/plan-citations-gate.test.mjs` — **P-05** (P-03 его не правит). Приёмка среза — зелёный focused gate + независимое read-only ревью; delta-верификация для исправлений.

```mermaid
flowchart TD
  P01[P-01 dsh-target.mjs] --> P02[P-02 манифесты]
  P01 --> P03[P-03 verify-гейты]
  P03 --> P04[P-04 CI]
  P01 --> P05[P-05 citation]
  P02 --> P05
  P05 --> P06[P-06 docs/delta]
  P06 --> P07[P-07 источники правды]
  P04 --> P08[P-08 Node-22]
  P03 --> P09[P-09 checkout 0.2.2]
  P09 --> P10[P-10 compat evidence]
  P09 --> P11[P-11 host-contract smoke]
  P02 --> P12[P-12 Cordis 4.1.0]
  P11 --> P13[P-13 preflight/boot-marker]
  P12 --> P14[P-14 client/i18n]
  P10 --> P15[P-15 full gate]
  P13 --> P15
  P14 --> P15
  P07 --> P15
  P08 --> P15
  P15 --> P16[P-16 independent verify M1]
  P16 --> P17[P-17 staging profile]
  P17 --> P18[P-18 repack/install]
  P18 --> P19[P-19 staging acceptance]
  P19 --> P20[P-20 bounded canary]
  P19 --> P21[P-21 rollback drill]
  P20 --> P22[P-22 pre-cutover backup]
  P21 --> P22
  P22 --> P23[P-23 cutover]
  P23 --> P24[P-24 post-cutover acceptance]
  P16 --> P25[P-25 preflight/product]
  P24 --> P26[P-26 plugin-market]
  P24 --> P27[P-27 sessionQuery diagnostics]
  P16 --> P28[P-28 UI borrows]
  P24 --> P29[P-29 ADR subagents]
  P24 --> P30[P-30 ADR projections/typert]
  P24 --> P31[P-31 ADR forge/worktrees/team-run]
  P24 --> P33[P-33 backlog triage]
  P25 --> P32[P-32 campaign REPORT]
  P26 --> P32
  P27 --> P32
  P28 --> P32
  P29 --> P32
  P30 --> P32
  P31 --> P32
  P33 --> P32
  P25 --> P34[P-34 финальный gate/owner package]
  P26 --> P34
  P27 --> P34
  P29 --> P34
  P30 --> P34
  P31 --> P34
  P32 --> P34
```

### M0 — Цель и гейты (S0)

**P-01. Единый источник цели.** Цель: убрать дублирование целевой версии. Files: create `scripts/dsh-target.mjs` (`TARGET_VERSION='0.2.2-rc.5'`, `TARGET_COMMIT='9c2670d3bce5275e0d1610272958121af87787bb'`, `SUPPORTED_RANGE='^0.2.2-rc.5'`, `TESTED_VERSIONS=['0.2.2-rc.5']`, `ADMITTED_UNTESTED=['0.2.2-rc.6','0.2.3','0.2.3-rc.1']` — примеры будущих, `NODE_VERSION='24.22.1'`, `RUNTIME_REFUSED=['0.2.0-rc.2','0.2.1-rc.4','0.2.1-rc.5','0.2.1','0.2.2-alpha.2','0.2.2-rc.1','0.3.0']` — существующие negative controls не сокращать), `tests/dsh-target.test.mjs`. npm-скрипт `verify:dsh-target` добавляет P-03 (root `package.json` — его write scope). Шаги: константы; тест, что оба манифеста несут `engines.dsh===SUPPORTED_RANGE`, peer тот же, CI-пин совпадает (парсинг `ci.yml`), `README` называет версию/диапазон, `TESTED_VERSIONS` непуст. Проверка: `node --test tests/dsh-target.test.mjs`; мутация «вернуть 0.2.1-rc.5 в controller» → красный. Evidence: `.work/analysis/2026-11-19/evidence/p01-target.log`.

**P-02. Манифесты и версия.** Files: `packages/controller/package.json` (engines/peer/version — владелец), `packages/web/package.json`, `tests/dsh-target-version.test.mjs`, `tests/peer-gate.test.mjs:74`, `tests/ui-package.test.mjs:160`, `tests/publish-manifest.test.mjs:98`, `tests/scripts-pack-idempotent.test.mjs:39` (ripple версии, F-12). Шаги: engines.dsh/peer → `^0.2.2-rc.5`; версия пакетов 0.2.0 + `CHANGELOG.md` (если D-08 A); **Cordis-пины не трогать здесь — P-12**. Проверка: typecheck (доказанной формой F-02); P-01-тест зелёный; `node --test tests/peer-gate.test.mjs tests/ui-package.test.mjs tests/publish-manifest.test.mjs tests/scripts-pack-idempotent.test.mjs`; мутация «version-литерал» → красный.

**P-03. Переписать и подключить verify-гейты.** Files: `scripts/verify-dsh-compatibility.mjs`, `scripts/verify-dsh-build.mjs`, root `package.json` (scripts `verify:dsh-build`, `verify:dsh-compat`, `verify:dsh` — единственный владелец root-скриптов), `tests/dsh-gates-wiring.test.mjs` (new), `tests/plan-citations-gate.test.mjs:69`. Шаги: константы из `dsh-target.mjs`; compat — обязательный `--dsh-checkout`, сверка SHA, версия из `app-boot/package.json`, матрица accept/refuse/untested; build — SHA/version; `verify-profile` — добавить marker `skipping profile bundle` + disabled-row (F-05); тест, что оба скрипта вызываются npm-скриптом и CI-шагом. Проверка: `node scripts/verify-dsh-compatibility.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` (после P-09) → PASS; удаление вызова из CI → тест красный.

**P-04. CI.** Files: `.github/workflows/ci.yml`, `tests/ci-pins.test.mjs`. Шаги: CLI-пин `@deepseek-ai/dsh@0.2.2-rc.5` + шаг сверки с `dsh-target.mjs`; добавить `verify:dsh-build`/`verify:dsh-compat` (checkout DSH: в CI — `npm i -g @deepseek-ai/dsh@ver` для mount-гейта, source-checkout compat — только локально/staging, зафиксировать это ограничение); **negative-control** `node22-refusal` **сохранить** (P-08/D-06), Node-матрицу приёмки держать на 24.22.1; тест парсит CI и проверяет пины/шаги. Проверка: `node --test tests/ci-pins.test.mjs`; мутация «удалить negative-control» → `peer-gate`-тест красный; YAML-валидация — существующими тестами (`tests/runner-canon`-класс).

**P-05. Citation-гейт под новую цель.** Files: `scripts/check-plan-citations.mjs`, `tests/plan-citations-gate.test.mjs`, create `.work/plan-v0.3/02-PLATFORM-DELTA-0.2.2-rc.5.md`, `README.md` (+status). Шаги: target/commit/delta-doc из `dsh-target.mjs`; positive control требует, чтобы delta-документ называл `9c2670d3`/`0.2.2-rc.5`; старые версии в исторических артефактах — без изменений; `0.2.1-rc.5` в активных документах — только со marker'ом «историческое/база»; CI запускает с `--dsh-checkout` при наличии checkout, иначе явный `scope=repository-only` (не самореферентно). Проверка: `node scripts/check-plan-citations.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5`; мутация «убрать 9c2670d3 из delta» → красный.

**P-06. Документы статуса.** Files: `README.md:423` + status-блок, `02-PLATFORM-DELTA-0.2.2-rc.5.md` (new), README plan-v0.3 pointer, `.work/analysis/2026-11-19/INDEX.md`. Шаги: заменить «DSH 0.2.1-rc.5 — единственная целевая версия» на тройку (live/staging/target) и диапазон; зафиксировать, что live не является рабочим MyWork до cutover. Проверка: `node scripts/check-plan-citations.mjs` PASS; `git grep 'единственная целевая версия'` пуст. Evidence: `evidence/p06-docs.log`.

**P-07. Комментарии/источники правды.** Files (единственный владелец): `pnpm-workspace.yaml:9`, комментарии в manifests/README с устаревшим диапазоном `>=0.1.7-rc.2 <0.3.0-0` (кроме historical docs). Шаги: удалить/переписать устаревшие объяснения; не менять фактическое поведение. Проверка: `git grep` не находит устаревший range-claim вне historical; `check:plan` PASS. Evidence: `evidence/p07-comments.log`.

**P-08. Negative-control Node 22 сохранить.** Files: `.github/workflows/ci.yml:88-116`, `tests/peer-gate.test.mjs:60-61`, `scripts/check-runtime.mjs`, README/CI-комментарии. Шаги: убедиться, что job `node22-refusal` и его проверка в `peer-gate` остаются; добавить комментарий «negative control, не поддержка Node 22»; **не** добавлять тест «в CI нет node < 24.9» (конфликтует с `peer-gate`). Проверка: `node --test tests/peer-gate.test.mjs`; мутация «удалить job» → тест `peer-gate` красный. Evidence: `evidence/p08-node22.log`.

### M1 — Совместимость и рантайм-конформность (S1)

**P-09. Checkout точного 0.2.2.** Цель: отдельный источник для всех runtime-доказательств, рабочий launcher не трогаем. Files (вне репо): `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5`. Шаги: `git clone`/`fetch` tag `dsh-v0.2.2-rc.5` в отдельный каталог, `git rev-parse HEAD == 9c2670d3…`, clean tree, frozen install (`pnpm 11.28.5`, Node 24.22.1), полный DSH build (9/9 gates), clean sdk-minimal boot exit 0; сохранить digest/логи в `.work/analysis/2026-11-19/evidence/p09-dsh-build/`. Проверка: `node scripts/verify-dsh-build.mjs --dsh-checkout …` → PASS. Evidence: build log, SHA, fingerprint.

**P-10. Compat evidence.** Files: `scripts/verify-dsh-compatibility.mjs` (готов P-03). Шаги: прогон против нового checkout; матрица: **refused** — существующие negative controls (`0.2.0-rc.2`,`0.2.1-rc.4`,`0.2.1-rc.5`,`0.2.1`,`0.2.2-alpha.2`,`0.2.2-rc.1`) + `0.3.0`; **accepted-tested** — `0.2.2-rc.5`; **accepted-untested** (admitted диапазоном, явно помечены) — напр. `0.2.2-rc.6`,`0.2.3-rc.1`,`0.2.3`; для controller и web. Evidence: `.work/analysis/.../evidence/p10-compat.log`. _(историческое состояние на 2026-11-19; неактуально после P-02/P-03 — актуальная цель в 02-PLATFORM-DELTA-0.2.2-rc.5.md)_

**P-11. Host-contract smoke на точном 0.2.2.** Цель: доказать конформность канонических 14 швов (§6C; runtime-smoke покрывает 11) до правок кода. Files: create `scripts/verify-dsh-host-contract.mjs` (запускается с `--dsh-checkout` и/или через staging host), `tests/host-contract-shape.test.mjs` (структурные ожидания). Шаги: на процесс-уровне 0.2.2 (staging sdk-minimal/web-профиль) проверить: cold `inspect` непустой сессии; `resolveAgent`; `list` → `items[].sessionId`; `follow` snapshot; `prompt`/`cancel`; `selectModel`; `agents.get`; `commands.execute('/permission …')`; `tokenMeter.measure`; `webServer` route+`requestRejection`. Результат — таблица «seam → работает/изменён/недоступен» с логами; при изменении формы — фиксированный дефект-пункт и правка `dsh-session.ts` в этом же срезе. Проверка: скрипт exit 0 + лог. Evidence: `.work/analysis/.../evidence/p11-host-contract.log`.

**P-12. Cordis 4.1.0.** Files: root `package.json:25` и `packages/controller/package.json` (devDep 4.0.5→4.1.0, peer `^4.0.2`→`^4.1.0` — единственный владелец cordis-полей), `pnpm-lock.yaml`, при необходимости `packages/controller/src/**` типы `Context/Service/Fiber`. Шаги: install доказанной формой (F-02), typecheck/build, точечные тесты controller. Проверка: typecheck 0; full gate в P-15.

**P-13. Собственный preflight и loud degradation (E-03).** Files: `packages/controller/src/index.ts`, `packages/controller/src/app.ts` (mount-проверки), `packages/web/src/client/index.ts`, `packages/web/src/index.ts` (host face), `tests/preflight.test.mjs`. Шаги: контроллер при mount проверяет host-version (semver-диапазон `TESTED_VERSIONS`) и наличие обязательных сервисов; при вне-tested-но-в-диапазоне — **обязательный** structured diagnostic (doctor/attention), не только console-warn, и событие для оператора; compat-гейт по этой версии считается непройденным до пере-прогона P-10; при отсутствии обязательного сервиса — typed отказ с понятной причиной (не тихий skip). Web: **сначала проверить, поддерживает ли клиентский манифест/seat required-маркер** (если нет — собственный boot self-check: панель делает capability-probe и показывает fail-state вместо тихой пустоты) + fail-state map (`notMounted/degraded/unauthorized/forbidden/locked/timeout`) вместо тихого warn. Проверка: тесты на каждый класс; негативный контроль — «убрать required/self-check → тест красный». `[P: способ зависит от W1 sub-05]`

**P-14. Client/i18n.** Files: `packages/web/src/client/locales.ts:879` (fallback), `packages/web/src/client/*` (locale registration), tests. Шаги: явная fallback-политика для 8 локалей; `ru` — нативный словарь без двойной регистрации; тест на unsupported locale → en, на `ru` → ru; проверить, что `document.lang` de/fr не ломает статический перевод. Проверка: focused locales-тесты + негативный контроль «убрать fallback → тест красный». Evidence: `evidence/p14-i18n.log`.

**P-15. Full gate M1.** Шаги: доказанная форма запуска (F-02): pinned Node 24.22.1 + явный `pnpm.mjs` + `npm_execpath` + `TEMP/TMP` вне репозитория (если `corepack` доступен — `corepack pnpm run check`); exit 0, fail/cancelled/skipped 0; source fingerprint до/после; записать totals; учесть урок R-06 (не доверять `corepack pnpm run <script>` без `-r`). Ожидаемо ≥2630 тестов + новые. Evidence: `.work/analysis/.../evidence/p15-gate.log`.

**P-16. Независимая верификация M1.** Отдельный read-only ревьюер (fresh-контекст, SLA ≤1 день): проверить гейты мутациями (вернуть старый пин → красный; отключить verify-вызов → красный; убрать required-маркер → красный), сверить ≥10 anchor-claims W1/W2, delta-верификация исправлений. **Acceptance:** все BLOCKER/MAJOR закрыты и delta-верифицированы; иначе M2 не начинается. Evidence: `verification/` review file.

### M2 — Staging 0.2.2 и приёмка (S2)

**P-17. Staging-профиль.** Files (вне репо): `C:/DSH-Backups/migration-20261119-rc5/{home,staging-home,mywork-pack}`. Шаги: копия live-профиля в изолированный `DSH_HOME`; инвентарь каждого установленного плагина: `engines.dsh`/peer/фактическая совместимость с 0.2.2; обновить версии по D-04, удалить retired-бандлы и orphan-строки, выбрать один locale/remote/marketplace путь; перегенерировать `cordis.yml`; установить staging-сборку MyWork; **захватить stderr/boot-лог**. **Критерий выхода инвентаря (F-09):** таблица `плагин → installed version → доступная 0.2.2-совместимая версия → решение (update/keep/disable/remove) → подпись владельца`; каждый плагин имеет решение, ни одного exemption. Проверка (критерий «смонтировано», а не «404/401»): `--dump-config` на изолированном `DSH_HOME` показывает активные `mywork-controller`/`mywork-web`; в stderr нет `skipping profile bundle` для MyWork; exact-маршрут `/api/mywork/v1/board/snapshot` отвечает **JSON-конвертом MyWork** (200, либо собственный `{"ok":false,...}`-отказ), а не generic `unauthorized` от prefix-обработчика `connection`; контроль `/api/nonexistent` для сравнения. Evidence: `migration-registry.json`, dump-config, boot log, инвентарь-таблица.

**P-18. Пересборка и установка MyWork.** Files: `scripts/pack.mjs:41` (комментарий о версии), `.tmp/pack/*.tgz`, profile lock, `tests/scripts-pack-idempotent.test.mjs:39` (имена/версии tarball'ов). Шаги: `node …/pnpm.mjs run pack:local` от HEAD (или `corepack pnpm run pack:local`, если доступен); пересчёт lock; staged install; сверить manifests/integrity; пересчитать имена tarball'ов при версии 0.2.0. Проверка: установленный bundle manifest = source; `verify-profile.mjs` (усиленный P-03) PASS; мутация «версия-литерал» краснит.

**P-19. Staging acceptance matrix.** Шаги: GUI mount; board snapshot/SSE; auth 401/403 на чужой Host/Origin; concrete LAN address (не wildcard), pairing, remote UI posture; ru/en локали; session links; evidence route body limits; панель при отсутствии controller показывает fail-state, а не тихую пустоту; lock-поведение. Evidence: скриншоты/логи/HTTP-таблицы в `.work/analysis/.../evidence/p19-staging/`.

**P-20. Bounded canary (owner-gated).** Один attempt через `AttemptRunPort → DshAgentRuntime`, exact route, ≤6 шагов, ≤100k токенов, separate worktree; не сбрасывать счётчики; фиксировать usage/бюджет/остановку. Уроки августовского canary: sizing контекста до запуска. Evidence: usage-лог, budget verdict.

**P-21. Rollback drill.** Восстановить старый профиль/launcher из свежего бэкапа на staging; controller mounts/stops; zero staged ops/open claims/stale leases; хеши live не изменены. Evidence: drill log.

**P-22. Pre-cutover freeze.** Остановить писателей; свежий coherent snapshot + restore-check; зафиксировать critical hashes, registry, rollback данные; разрешение владельца. Evidence: snapshot manifest, hashes.

### M3 — Cutover (S3, owner-gated)

**P-23. Cutover.** Переключить рабочий launcher/профиль на 0.2.2-rc.5 (отдельный checkout через `DSH_CHECKOUT`, сохранив старый launcher/rollback); **провижининг Node (F-04/R-12):** launcher-обёртка должна стартовать под pinned Node 24.22.1, потому что живой хост сейчас работает на Node 26.13.0, который `check-runtime` отвергает; альтернатива — явное решение владельца принять 26.x и снять runtime-политику (не рекомендуется без отдельного гейта). Старт; проверить: нет skipped bundles, board/session routes, doctor/recovery. Окно простоя — согласовать (D-09). Evidence: boot log, HTTP-таблица, hash-сверка.

**P-24. Post-cutover acceptance.** Node-политика: приёмка DSH — pinned 24.22.1 (F-02/F-04); фиксировать фактический Node launcher'а и расхождения с политикой; полный check, все plugin/GUI функции по check-листу, task smoke (create→plan→run→review→done на fake-model и один bounded real), наблюдение; при провале — rollback по ledger-процедуре. Evidence: acceptance report; только после этого M3 считается достигнутым.

### M4 — Экосистемные заимствования, решения и закрытие (S4/S5/S6)

**P-25. Preflight/product hardening (Tier2).** Files: `packages/controller/src/index.ts`, новый `packages/controller/src/diagnostics.ts` (или ближайший существующий), `packages/web/src/client/**`, `tests/preflight.test.mjs`. Шаги: вынести E-03 в продуктовый уровень — structured preflight-report в doctor/attention, коды классов; тесты для каждого класса. Проверка: focused-тесты; негативный контроль «нет сервиса → typed отказ». Evidence: `evidence/p25-preflight.log`.

**P-26. plugin-market index.** Files: new `docs/plugin-market/index.json` (формат 1) + README установки; source-артефакт — git-тег или npm-пакет после снятия `private:true` (F-17). Шаги: собрать запись, валидировать по схеме `boot/plugin-market`; публикация — отдельное решение владельца (D-08). Проверка: схема-валидация + dry-run чтения `plugin_market`; до публикации index не коммитится как живой. Evidence: `evidence/p26-market.json`.
**P-27. sessionQuery diagnostics.** Files: новый `packages/controller/src/session-query-diagnostics.ts` (под флагом), `tests/session-query-diagnostics.test.mjs`. Шаги: read-only адаптер к `ctx.sessionQuery` для диагностики доски/прогонов; без продуктовой зависимости и без записи; проверить на точном 0.2.2. Проверка: focused-тесты + smoke на staging. Evidence: `evidence/p27-sessionquery.log`.
**P-28. UI borrows Tier2.** Files: `packages/web/src/client/**` (fail-state map, SSE state machine, apply-guard, DOM attributes), `packages/web/src/client/locales*.ts`, `tests/web-*.test.mjs`. Шаги: fail-state map (`notMounted/degraded/unauthorized/forbidden/locked/timeout`) + retry, `reconnecting` вместо ошибки при обрыве SSE, apply-guard от двойного apply, `data-dsh-panel-entry`/`data-dsh-plugin` атрибуты; a11y не регрессировать (клавиатура/focus/announcer уже есть). Проверка: focused web-тесты + негативные контроли. Evidence: `evidence/p28-ui.log`.
**P-29. ADR: ctx.subagents как транспорт attempt (Tier3).** Files: `docs/decisions/ADR-0xx-subagent-transport.md` (new), спайк-код вне прод-пути (`.tmp/spike-*`), conformance-тест. Шаги: спайк ≤2 дней — один attempt под флагом через `ctx.subagents` (fork-контекст, континуируемость), сравнение с текущим `DshAgentRuntime`; решение ADR (adopt/defer), без включения по умолчанию. Проверка: conformance-тест спайка; ADR-ревью. Evidence: `evidence/p29-spike.md`.
**P-30. ADR: sessionProjections/Typert (Tier3).** Files: `docs/decisions/ADR-0xx-board-feed-rpc.md` (new), спайк. Шаги: оценить миграцию board feed на `ctx.sessionProjections` (`changes[]`, `stateVersion`, checkpoints) и RPC на Typert; измерить стоимость/риски; решение ADR. Проверка: ADR-ревью + измеримый критерий (стоимость, риск, срок) и явное решение adopt/defer. Evidence: `evidence/p30-spike.md`.
**P-31. ADR: forge/worktrees/team-run (Tier3).** Files: `docs/decisions/ADR-0xx-hosted-integration.md` (new). Шаги: hosted-режим integrator через `ctx.forge.merge({headSha})`, `ctx.worktrees` для hosted, opt-in team-run через официальный Agent Teams; отдельно — решение владельца о продуктовой позиции. Проверка: ADR-ревью + явное решение adopt/defer и продуктовое решение владельца. Evidence: `evidence/p31-adr.md`.
**P-32. Campaign REPORT.** Files: `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/REPORT.md` + логи из evidence-каталогов. Шаги: base/head SHA, что сделано/не сделано, gate-логи, reviews, границы; ссылки на W1–W3 и срезы P-25…P-33. Проверка: REPORT ссылается на все срезы и логи; ни одного «PASS» без evidence. Evidence: сам REPORT.
**P-33. Бэклог-триаж.** Files: `.work/plan-v0.3/24-STAGE5-CONTINUATION-2026-11-02.md` §1.1/§16, `README.md`, `01-MASTER-PLAN.md` §16 (статусы). Шаги: обновить §1.1/§16/README; закрыть/пометить 17 текстовых R-* (D-10); переназначить runtime-триггеры 12 R-* на первое deployment-наблюдение; статусы T-*; исторические артефакты не переписывать. Проверка: `check:plan` PASS, `ledger-sync --strict` PASS; нигде не заявлен «Stage 5 закрыт». Evidence: `evidence/p33-triage.log`.
**P-34. Финальный gate и owner package.** Files: campaign REPORT, gate-логи. Шаги: full check (форма F-02) + citation + ledgers + **финальное независимое ревью кампании (fresh, SLA ≤2 дня)** + delta-верификация; пакет приёмки владельцу (`READY_FOR_REVIEW`/`BLOCKED`, не «PASS»). Acceptance: все BLOCKER/MAJOR закрыты; MINOR/NIT — с записью решения (fix/defer/owner).

**Оценка объёма (P, низкая уверенность):** M0 — 2–3 дня; M1 — 3–5; M2 — 5–10 (зависит от plugin-обновлений и canary); M3 — 2–3 + окно простоя; M4 — 3–5; спайки/ADR после — 3–5; итого ≈20–30 инженерных дней с review, без остатка Stage 5. Переоценка после P-16.

---

## 8. Гейты и приёмка кампании

**Срез-гейты (каждый):** focused-тесты + typecheck + build; для runtime-срезов — прогон на точном checkout; независимое read-only ревью (fresh-ревьюер) + delta-верификация находок; evidence-файл с командами/exit-кодами/логами.

**Кампания принимается только при всех пунктах:**
1. `dsh-target.mjs` — единственный источник; манифесты/CI/README/тесты/citation-гейт проверяются против него; P-01/P-04 тесты зелёные; мутации краснят.
2. `verify-dsh-build` + `verify-dsh-compatibility` **вызываются** npm/CI и дают PASS на точном checkout; `verify-profile` падает при `skipping profile bundle`/disabled-row (F-05).
3. Полный канонический check **exit 0** на pinned Node 24.22.1 доказанной формой запуска (F-02: `corepack` может отсутствовать; pinned `node.exe` + `pnpm.mjs` + `npm_execpath` + `TEMP/TMP` вне репо): fail/cancelled/skipped 0; source fingerprint до/после; totals ≥2630 + новые.
4. Staging: MyWork оба бандла активны (нет skipped), boot-log захвачен, acceptance matrix зелёная, canary завершён в объявленном бюджете (или честно остановлен), rollback drill PASS.
5. Cutover выполнен по P-22/P-23/P-24 с захваченными логами, доступным откатом и зафиксированным Node лаунчера (pinned 24.22.1 или решение владельца, F-04/R-12).
6. `check:plan` PASS (`scope=full`, с `--dsh-checkout` где доступен), `check:ledgers` PASS, `git diff --check` PASS.
7. Независимые ревью M1 и M2/M3; все BLOCKER/MAJOR закрыты; delta-верификация.
8. Ни одного version-exemption MyWork; ни одного секрета/credential в отчётах и коммитах.
9. Campaign REPORT фиксирует границы: Stage 5 не закрыт; T05/T09/T10/T17 остаются; Harness²/canary-политика — отдельно.

**Что кампания НЕ доказывает:** production-полезность и p95 latency; полноту Stage 5; будущие 0.2.x (диапазон лишь допускает, но не доказывает); новые adoption Tier3; производительность board на реальных объёмах.

---

## 9. Риски, стоп-условия, бюджет

| ID | Риск | В/В | Митигация | Триггер пересмотра |
|---|---|---|---|---|
| R-1 | Живой профиль «выглядел работающим», но MyWork не смонтирован → ложная уверенность | В | E-03 + P-17/P-19 нет skipped; `--dump-config`; boot-лог | любой `skipping profile bundle` |
| R-2 | rc-churn: 0.2.2-rc.6/0.2.3 ломают диапазон | В | диапазон `^0.2.2-rc.5`; tested set; перезапуск compat-гейта при новом теге; staging пин точный | новый тег в npm `next` |
| R-3 | Сторонние плагины профиля не имеют 0.2.2-совместимых версий | В | инвентарь P-17; удаление/отключение по D-04, без exemptions | плагин без обновления |
| R-4 | Cordis 4.1.0/Include journal меняет поведение патчей профиля | С | P-06/P-17 перегенерация; не править `cordis.yml`; `flush()`-семантика в процедурах | расхождение config после рестарта |
| R-5 | Тихая деградация клиента (boot audit) | С | required-маркер/capability-probe P-13 + acceptance P-19 | «панель пустая без ошибки» |
| R-6 | sessionController формы ответов изменены | В | P-11 smoke + правки в том же срезе | smoke-расхождение |
| R-7 | Canary превышает бюджет / sizing как в августе | С | ≤6 шагов, ≤100k, pre-sizing, не сбрасывать счётчики | budget refuse |
| R-8 | Cutover без качественного снапшота → потеря данных | Н/В | P-22 freeze+restore-check; однонаправленность | hash mismatch |
| R-9 | Adoption Tier3 втягивает кампанию в архитектурную переделку | С | D-05: только ADR/спайки; M4 после M3 | попытка включить по умолчанию |
| R-10 | План-корпус: 17 текстовых дефектов и устаревший README наследуются | В | P-33 triage; D-10 | повторение противоречий |
| R-11 | CI-гейты остаются «зубами без челюсти» | В | E-02 мутационные контроли в P-16 | гейт зелёный при старом пине |
| R-12 | Node/toolchain лаунчера: живой хост на Node 26.13.0, а политика/гейт пинят 24.22.1; `corepack` отсутствует, первый `pnpm` — сломанный shim (F-02/F-04) | В | провижининг pinned Node для launcher (P-23); доказанная форма запуска гейта (P-15); решение владельца для 26.x | `check-runtime` refuse на живом launcher; гейт не воспроизводится |

**Стоп-условия (остановить соответствующие действия, сохранить доказательства, диагностировать):** два подряд инфраструктурных отказа одного внешнего шага без новой причины; неверный SHA/clean-tree у checkout; обнаруженная утечка секретов/credential; любое расхождение live-хешей при cutover; превышение canary-бюджета; отсутствие разрешения владельца на cutover; невозможность отката (нет свежего снапшота/хешей); изменение целевого тега upstream во время кампании (пересмотр D-01). Независимые read-only проверки и планирование продолжаются.

**Бюджет:** см. D-09/§7; дневной потолок не задан (R-60 исторически), этапный потолок объявляется явно; простой GUI в cutover — согласованное окно.

---

## 10. Судьба остаточного backlog v0.3 (triage)

Источник — [W2 sub-04](../analysis/2026-11-19/implementation-audit/sub-04-open-work.md). Кампания 29 **не закрывает** Stage 5.

| Класс | Элементы | Решение в этой кампании |
|---|---|---|
| Platform-bound, перекрывается кампанией | T04 (входной compat gate) | заменяется P-01…P-11; T04 закрыть как superseded с записью |
| Platform-bound, входит в объём | T19 (packaging/cutover/canary) | P-17…P-24; после M3 считать выполненным в объёме ledger'а |
| Platform-bound, продолжать после M3 | T05 (остаток), T09 (5 границ), T10 (GUI published evidence/deep link), T17 (doctor aggregation + HTTP/CLI publish route) | не трогать до M3, кроме rebase-проверок; порядок из sub-04 §5: T17 → T10 → T09 non-diff/verification/expiry → T09 no-worktree → T05 цепь → T11 → T12 → T14/T19 → T13/T15/T16 → T20 |
| Не зависит от платформы | 17 «отправлено» R-* (R-02…R-22-класс) | D-10: закрыть/пометить историческими в P-33, влияющие (R-04/R-06/R-08/R-21/R-22) исправить |
| Runtime-триггеры | 12 «записано» R-* (R-62…R-86) | первый реальный deployment этой кампании — их триггер; перепроверить в P-24/P-33 и записать наблюдения, не «закрывать» без evidence |
| Research/optional | T18/T21/T22, Harness² | вне объёма; не release dependency |
| Устаревшие status-блоки | README:3/17/21, «полный T09 закрыт/открыт» | P-06/P-33: одна актуальная строка статуса со ссылкой на 24 §1.1 и эту кампанию; историческое не переписывать |

---

## 11. Порядок запуска и роли

1. Владелец подтверждает D-01/D-02/D-03/D-09 (минимум) — без них M0 можно делать, M2/M3 нельзя.
2. Lead кампании фиксирует E-01…E-05; исполнители — по срезам; один writer на файл; migrations/catalogs/exports — один integrator.
3. S0 (P-01…P-08) и P-09/P-12 можно вести параллельно; P-11 зависит от P-09; P-13/P-14 после P-02/P-11; M1-gate — P-15/P-16.
4. M2 — только после M1 PASS и инвентаря плагинов; P-20/P-21 — до P-22. M3 — только по разрешению владельца и после P-22.
5. M4 и ADR — после M3; исключение — P-25/P-28 (M4-prep, не зависят от cutover, допустимы после M1); Tier3 не включать по умолчанию.
6. Отчётность: каждый срез — evidence-файл; кампания — REPORT + независимые ревью + final gate; приёмка — владелец.

---

## 12. Источники

- Платформа: tags `analysis-dsh-v0.2.1-rc.5` (`b830ec950`) → `analysis-dsh-v0.2.2-rc.5` (`9c2670d3`); `docs/upgrade-guide/**`, `docs/persistence-changes/**`, `packages/boot/app-boot/src/{plugin-compatibility,compatibility-preflight,profile}.ts`, `packages/api/session-controller/**`, `packages/agent/**`, `packages/client/**`, `packages/bundle/{base,web-app}/**`.
- MyWork: HEAD `e990018`; `packages/{controller,web}/package.json`; `packages/controller/src/{index,app,dsh-session,attempt-run}.ts`; `packages/web/src/client/**`; `scripts/{verify-dsh-build,verify-dsh-compatibility,verify-profile,check-plan-citations,check-runtime}.mjs`; `tests/**`; `.github/workflows/ci.yml`.
- Исследования кампании: [W1](../analysis/2026-11-19/platform-delta/REPORT.md), [W2](../analysis/2026-11-19/implementation-audit/REPORT.md), [W3](../analysis/2026-11-19/ecosystem/REPORT.md), [INDEX](../analysis/2026-11-19/INDEX.md).
- История: [02-PLATFORM-DELTA-0.2.1-rc.5](02-PLATFORM-DELTA-0.2.1-rc.5.md); [migration ledger](../reports/dsh-migration-2026-10-31.md); [24 §1.1/§11](24-STAGE5-CONTINUATION-2026-11-02.md); [28](28-FULL-T09-2026-11-08.md).
- npm: `@deepseek-ai/dsh` dist-tags `latest=0.2.2-rc.1`, `next=0.2.2-rc.5`; publish times 2026-11-04…11-18.

**Границы документа:** это план коррекции, а не исполнение; ни одна задача не выполнена этим документом; продуктовый код, живой профиль, рабочий launcher и staging не изменялись. Приёмка — за владельцем.

## 13. Ревизии (append-only)

- **R29-REV-1 · 2026-11-19** · причина: citation-гейт (retired-target rule, P-05) требует historical-маркер на датированной факт-базе плана · затронуты строки: 3, 5, 17, 40, 42, 43, 291 (исходные номера; правки — только дописанные в конец строк пометки, факты не изменены) · актуальная цель и следствия дельты — `.work/plan-v0.3/02-PLATFORM-DELTA-0.2.2-rc.5.md`.
- **R29-REV-2 · 2026-11-19** · причина: retired-range rule расширен на диапазон `<0.3.0-0` в V-M0-delta (task-24) · затронута строка 41 (исходный номер; дописана только пометка в конец строки, факты не изменены) · актуальный диапазон — `SUPPORTED_RANGE` в `scripts/dsh-target.mjs` и `02-PLATFORM-DELTA-0.2.2-rc.5.md`.
- **R29-REV-3 · 2026-11-20** · причина: применён P-33 (D-10) после M3 — append-only маркеры статусов/диспозиций в `01-MASTER-PLAN.md` §16 (17 textual + 12 runtime R-*), одна актуальная статус-строка в README/24 §1.1/plan README, cutover-факт в README «Статус платформы DSH»; факты истории не переписаны · P-26: draft plugin-market index в `docs/plugin-market/` (публикация — отдельное решение D-08, НЕ выполнялась).
