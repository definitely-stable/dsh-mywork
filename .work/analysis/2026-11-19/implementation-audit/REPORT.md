# REPORT — W2: аудит текущей реализации MyWork и реальный статус гейта

**Дата:** 2026-11-19 (Asia/Yekaterinburg). **Объект:** `H:\Repo\DSH-MyWork`, ветка `stage5/board-surface`, HEAD `e990018` (09.11.2026, docs-коммит поверх полной кампании T09). Рабочее дерево: untracked `.claude/` (пользователя, не трогал) + untracked `.work/…` evidence; tracked-изменений нет (проверено `git status --porcelain` после всех работ).
**Уровни:** [C] подтверждено первоисточником/командой, [R] риск/вывод из кода без прямого runtime-лога, [G] пробел, [P] предложение, [H] историческое.
**Слайсы:** `01-api-surface.md`, `02-runtime-deployment.md`, `03-gates.md`, `04-open-work.md`, `05-fragility-rank.md`, а также интегрированные `sub-04-open-work.md` (Lead) и `sub-06-version-pins.md` (Lead).

## 0. Вердикт в пяти пунктах

1. **[C] Код и гейт — зелёные.** HEAD проходит собственный полный канонический `check`: **2630/2630 тестов, 0 fail/skip, exit 0** (≈24 мин под pinned Node 24.22.1). Это реальный, а не предполагаемый результат (`03-gates.md`).
2. **[C] Платформенный таргет заморожен на 0.2.1-rc.5 exact-пином** в обоих бандлах; по собственной матрице admission MyWork **не монтируется на DSH 0.2.2-rc.5** (и на любом 0.2.2-*) без смены 4 полей манифестов и 12 файлов пинов (`05` #1, `sub-06` §5).
3. **[C] Живой GUI (127.0.0.1:3080) — старый DSH 0.2.0-rc.2 из dev-запуска исходников**, и MyWork в нём **тихо не работает**: controller-бандл несовместим по peer → `skippedBundles` (stderr, патч не применён), web-бандл допущен → мёртвая клиентская панель (`02` §2-3).
4. **[C] Деплой разъехался**: cutover не выполнялся (`"cutover": false`), установленный controller — сборка 07.11, tarball 09.11, lock держит чужую integrity; live profile дрейфанул после staging-подготовки 02.11 (`02` §2).
5. **[R] Caveat**: прямой строки `skipping profile bundle` нет (stderr живого сервера не сохранён), но п.3 подтверждён тремя независимыми линиями доказательств: код старого хоста (`profile.ts:666-683`), отсутствие exact-маршрутов по HTTP-дискриминатору (plain 401 как у несуществующего пути) и матрица admission на реальных реализациях. Для cutover — обязательно сохранять stderr.

## 1. Состояние реализации (по коду/гейту, а не по планам)

| Область (пакет) | Состояние | Доказательство |
|---|---|---|
| `@dsh-mywork/controller` | **[C]** собирается (lib/index.js 2.24 MB), монтируется сервисом `myworkController`, публикует `myworkAdapters`/`myworkClock`, корректно снимается; config валидируется fail-loud | smoke 14/14 `ok` (`03` §2); `index.ts:1273,1660-1677`; `contracts/src/index.ts:12,18,25` |
| Board: read-проекция, команды/moves, SSE-события, JSON-ошибки, auth-fence | **[C]** реализовано и покрыто тестами гейта: три точных маршрута + resolve-attention + evidence; 401/403/405/413/503; SSE heartbeat/backpressure/caps | `web-routes.ts`, `attention-routes.ts`, `decision-delivery-routes.ts`; тесты в `gate-check.log` |
| Human decisions / attention / delivery | **[C]** маршруты и команды реализованы; pending/answer/delivery с fence | `web-routes.ts:76-77`, `decision-delivery-routes.ts:33` |
| Review path (verdict tool, evidence, provider) | **[C]** реализован, тесты в гейте; но в дефолтных композициях честно пишет «review path not composed (missing-seams): evidence, isolation» | smoke stderr (`03` §2); `review-run.ts:99,678-688`; `app.ts` composition |
| Execution / scheduler / lease / planner / storage / evidence / gate-runner / worktree-adapter / memory-native / beads-adapter | **[C]** 15 пакетов собираются и типизируются; 2630 тестов проходят (попытки, гейты, plan mutation, recovery, worktrees) | `03` §2; `.tmp/checks/29620/tests.out.log` |
| Scheduler в изолированной композиции | **[C]** в smoke «not armed (incomplete-observation): missing sources: instances» — по дизайну требует источников; в тестах armed-сценарии покрыты | smoke stderr; тесты гейта |
| Web-панель | **[C]** host-face пустой (by design), client `lib/client.js` 205 056 байт; слоты `sidebar.panellist`/`main`, store, i18n ru/en, стили; UI-тесты (drag, inspector, focus, a11y-часть) в гейте | `packages/web/package.json:26-31`; `web/src/client/index.ts:241-315`; `03` §2 |
| Runtime-политика Node/SQLite | **[C]** реализована: `PINNED_NODE=24.22.1`, WAL-reset safety, negative CI-job на Node 22 | `scripts/check-runtime.mjs:26-29`; `ci.yml:18-23,94-122` |
| Stage 5 целиком | **[G]** не закрыт: T05/T09/T10/T17 и 30 R-* открыты | `04-open-work.md` |

## 2. Поверхность сопряжения с DSH (сводка; полностью — `01-api-surface.md`)

- **[C] Манифесты**: `dsh.bundle.patch` — единственная bundle-декларация; у web плюс `dsh.client.platform: web`; `engines.dsh` и peer `@deepseek-ai/dsh` = **ровно `0.2.1-rc.5`**; cordis peer `^4.0.2`; **поля `dsh.dsh` нет** (грепом по пакетам/тарболлам). `packages/controller/package.json:19-34`, `packages/web/package.json:26-44`.
- **[C] Host-сервисы через строковые имена/структурные типы (14 швов)**: `webServer.register` + `connection.requestRejection`; `sessionController` (inspect/resolveAgent/create/list/selectModel/prompt/cancel/follow); `agents`; `commands`; `tokenMeter.measure`; `sessions.get?`; `llm`; `tools.register` (tool `mywork_review_verdict`); `productTelemetry`; client `slots`, `locale`, `@deepseek-ai/dsh-client-store`, module-loader `window.__ModuleLoader__`. Якоря — `01` §2, §4.
- **[C] Прямых value-импортов платформы мало**: `@deepseek-ai/cordis` (9), `@deepseek-ai/dsh-client-store` (5), по 1 — `dsh-home-paths`, `host-product-telemetry-otel`, client-ui-* (типы/сборка). Это не «мелкая связность»: main-риск не в импортах, а в **скопированных внутренних контрактах** (session/agents/commands/llm/webServer/tools) — при 0.2.2 их смена ломает MyWork тихо (fail-soft warn), а не громко.
- **[C] Не используются**: platform storage/checkpoint, schedule, subagent, workflow, goal, plan, todo, memory, session-query, typert, deliverables, hooks. MyWork дублирует их своими сервисами (SQLite/node:sqlite, memory-native, SSE). Для 0.2.2 это значит: часть платформенных изменений пройдёт мимо, но и новые примитивы (checkpoint/schedule/deliverables) не используются.
- **[C] Поверхность публикации**: контроллер публикует 3 сервиса в host-context; UI-пакет — пустая host-половина + client. Единственный host-tool: `mywork_review_verdict` (только внутри review-run, scoped через `ctx.inject(['tools'])`).

## 3. Deployment / version truth (полностью — `02-runtime-deployment.md`)

- **[C] Живой runtime**: GUI 3080 обслуживает **DSH 0.2.0-rc.2** (`dsh-v0.2.0-rc.2`=`639ed01539`), запущен `node --import tsx/esm apps/cli/src/bin.ts "web"` (PID 37604, старт 19.11.2026 01:55:51) с Node **v26.13.0**; профиль `C:\Users\Dmitry\.dsh\profiles\web` (bundles включают оба MyWork-пакета; `patchReload: live`; webserver `host: 0.0.0.0:3080`; MyWork-строк в `cordis.patch.yml` нет).
- **[C] Что реально произошло на boot**: старый хост читает только `peerDependencies`; при загрузке профиля несовместимый **bundle** уходит в `skippedBundles` (`skipping profile bundle …: Plugin … incompatible …`, stderr; патч не применяется) — `profile.ts:666-683,118-121`, `apps/cli/src/profile-boot.ts:170`; exemption-файла `compatibility.json` в профиле нет. Итог по бандлам: `controller` — **DENY → skipped** (нет сервисов/маршрутов/данных; state-DB не обновлялась с 07.11), `web` — **ACCEPT → смонтирован** (мёртвая панель). Подтверждено матрицей `admission-matrix.log` на реальных реализациях обоих хостов **и HTTP-дискриминатором**: `GET /api/mywork/v1/board/snapshot` даёт plain `401` без `content-type`, идентично несуществующему пути (отказ prefix-обработчика `connection`), тогда как fence контроллера вернул бы `401`+`application/json`+конверт → exact-маршрутов MyWork нет. Повторено независимо от Lead-субагента (`sub-02b-live-mount-probe.md`).
- **[C] Версионный треугольник и дрейф**: source (HEAD, exact 0.2.1-rc.5) ≠ packed tarball controller 09.11 (`wIbUp…`) ≠ installed controller 07.11 (`eec9252e…`) ≠ lock-integrity (`uHn5ZRND…`); installed web — старый range-манифест, source — exact. Staging checkout `C:\Reposit\deepseek-harness\dsh-0.2.1-rc.5` = `b830ec950`, app-boot 0.2.1-rc.5. Staging data `C:/DSH-Backups/migration-20261031-rc5` — подготовка 02.11, `"cutover": false`, staging-home пинит другие версии сторонних плагинов, чем live.
- **[C] Cutover сейчас**: потребует остановки старого сервера (down-time 3080), запуска 0.2.1-rc.5-хоста на Node 24.9+, **пересборки/переустановки MyWork-пакетов от HEAD** (сейчас поставились бы старые сборки), обновления lock, и захвата boot-лога для проверки admission. Плюс известные блокеры из `dsh-migration-2026-10-31.md:77-83` (локализация/приёмка плагинов/canary).

## 4. Реальный результат гейта (полностью — `03-gates.md`)

- **[C] Окружение**: штатный `node` = v26.13.0 → `check-runtime` отказ (лог `gate-check-env-refusal.log`). Полный прогон выполнен под pinned **Node 24.22.1** (бандл Codex; явный путь), pnpm 12.4.2 (`pnpm.mjs`), `TEMP/TMP=C:\Users\Dmitry\AppData\Local\Temp`, `NODE_OPTIONS=--max-old-space-size=8192`.
- **[C] Итог: `GATE_EXIT=0`**, 02:14:22→02:38:24. Шаги: runtime PASS (`sqlite 3.53.4, WAL-safe`); typecheck PASS (15/16 workspace projects); build PASS (15 пакетов, client 205 056 B); smoke PASS (14/14); **tests 2630 tests / 2630 pass / 0 fail / 0 skipped / 0 todo**, duration 1 011 147 ms; plan-citations PASS (scope=full, `version=0.2.1-rc.5 commit=b830ec950`, 59 advisory); ledgers PASS (56 карточек, 0 mismatches). Лог 278 742 B / 3105 строк.
- **[C] Отдельно**: `verify-dsh-compatibility.mjs --dsh-checkout …dsh-0.2.1-rc.5` → **PASS (12 verdicts)**; admission-матрица — исполнена (см. `02` §3). Не запускались: CI gate P (`verify-profile` против живого профиля), Node-22 negative job, real-bd CI-job, cutover-репетиция — причины в `03` §5.

## 5. Топ-8 рисков (полный ранжированный список — `05-fragility-rank.md`)

| # | Риск | Severity | Кат. | Ключевое доказательство |
|---|---|---|---|---|
| 1 | exact-пин `0.2.1-rc.5` → **не монтируется на 0.2.2** | **Blocker** | 0.2.2 | манифесты :28-34/:38-44; admission-matrix |
| 2 | orphan-гейты версии (`verify-dsh-*` никем не вызываются) → тихий зелёный на снятом таргете | High | ANY | `sub-06` §3; я запускал вручную |
| 3 | скопированные внутренние контракты DSH (session/agents/commands/llm/webServer/tokenMeter/tools) | High | 0.2.2 | `dsh-session.ts:86-92,202-265`; `index.ts:1567-1579` |
| 4 | клиентские швы (слоты `sidebar.panellist`/`main`, module-loader, client-store, locale) | High | 0.2.2 | `web/src/client/index.ts:241-315`; `build-client.mjs:37-47` |
| 5 | живой GUI уже тихо не работает; boot-лог нигде не сохраняется | High | ANY | `02` §3; `[G]` нет лога |
| 6 | дрейф артефактов деплоя (installed ≠ packed ≠ lock ≠ source) | High | ANY | `02` §2 (SHA/лок) |
| 7 | Node-политика: гейт требует 24.22.1, системный node = 26.13.0; Node 24 только в бандле Codex | Medium-High | ANY | `03` §1 |
| 8 | **беззубые проверки таргета**: тесты/гейты exact-string и self-referential, CI-пин CLI не проверяется | Medium | 0.2.2 | `sub-06` §3; `verify-dsh-compatibility.mjs:17-20` |

Дополнительно Medium: tool-регистрация (#8 в `05`), `tokenMeter`-форма (#9), профиль/lan-bind/link-зависимости (#10), сборка/тулчейн (#11).

## 6. Что обязательно изменить до принятия DSH 0.2.2-rc.5

### 6.1 Retarget-правки (14 файлов + внешний документ; из проверенного `sub-06-version-pins.md` §5)

1. `packages/controller/package.json:30` (`engines.dsh`) и `:34` (peer `@deepseek-ai/dsh`) → `0.2.2-rc.5` (или диапазон — отдельное решение владельца; опции A/B в `sub-06` §4, **без выбора мной**).
2. `packages/web/package.json:39` (peer) и `:44` (`engines.dsh`) → то же значение.
3. `.github/workflows/ci.yml:203` — CLI-пин `@deepseek-ai/dsh@0.2.2-rc.5` (+ комментарий :201 «align with engines.dsh»).
4. `README.md:423` — целевая половина claim'а (историческая клауза про 0.2.0-rc.2 остаётся).
5. Тест-литералы: `tests/dsh-target-version.test.mjs:8,9`; `tests/peer-gate.test.mjs:74`; `tests/ui-package.test.mjs:160`.
6. `scripts/verify-dsh-build.mjs:13,15,28` — SHA/версия/текст под 0.2.2-rc.5 (`9c2670d3…` — полный SHA взять из тега).
7. `scripts/verify-dsh-compatibility.mjs:12-13,17,19,20` — commit, список вердиктов, admitted=0.2.2-rc.5, refused-контроль 0.2.1-rc.5, форма `requirements`.
8. `scripts/check-plan-citations.mjs:62,65,368,370` + новый delta-документ `02-PLATFORM-DELTA-0.2.2-rc.5.md`; `tests/plan-citations-gate.test.mjs:69` (regex имени).
9. `pnpm-workspace.yaml:9` — убрать стейл-claim про диапазон `>=0.1.7-rc.2 <0.3.0-0`.
10. **Внешний якорь**: тесты не должны оставаться self-referential — добавить проверку «значение пина == реальный checkout/CLI» (иначе «согласованная» правка+тест всегда зелёная, `sub-06` §3, `[P]`).

### 6.2 Швы (после W1: точный список изменений 0.2.1→0.2.2)

11. Сверить по W1 и адаптировать: `dsh-session.ts` (session/agents/commands), `model-catalog.ts` (`llm`), `index.ts:1567-1593` (`webServer`/`connection`), `budget-meter.ts`/`tokenMeter`, `review-run.ts` (`tools`), `web/src/client/*` (slots/locale/client-store/module-loader). Для каждого — либо подтвердить совместимость, либо добавить версион-адаптер; **тихие fail-soft** заменить на диагностируемый отказ/лог.
12. Включить в cutover-процедуру **захват stderr/лог-файла boot'а** и проверку: `mywork-controller` не в `skippedBundles`, его сервис и маршруты живы (200/401, не 404).

### 6.3 Деплой (перед cutover)

13. `pnpm run pack:local` от HEAD → переустановить оба пакета в профиль, обновить lock (сейчас lock = старая integrity); проверить `dsh-mywork/state` совместимость.
14. Решить: переезд на 0.2.1-rc.5 сейчас или сразу 0.2.2-rc.5; staging-подготовка 02.11 устарела (дрейф профиля и пинов сторонних плагинов) — пересоздать или заморозить live-набор.
15. Прогнать: `pnpm run check` (под pinned Node 24.22.1), `verify-dsh-build`, `verify-dsh-compatibility` (новый таргет), `pnpm run verify:profile` на staging-home, GUI-smoke; **все — с сохранением логов**.
16. CI: закрыть дыры `sub-06` §3 — вызывать `verify-dsh-*` из CI/npm-скрипта, проверять `ci.yml:203` тестом, дать `check-plan-citations --dsh-checkout` в CI.

## 7. Открытые вопросы / неуверенность

- **[G]** Реальное изменение контрактов 0.2.2 (session/agents/commands/webServer/tokenMeter/slots) — предмет W1; без него п.6.2 — это список «где смотреть», а не «что менять».
- **[G]** Boot-лог живого сервера не сохраняется; вердикт §3.2 — из кода+матрицы, не из лога. При следующем старте — включить capture stderr.
- **[C]** Lead-файлы `sub-04-open-work.md`, `sub-06-version-pins.md`, `sub-02b-live-mount-probe.md` прочитаны и интегрированы; по sub-04 и sub-06 спот-верифицировано по 3+ утверждения (см. `04` §3, `03` §3); sub-02b проверен независимо: HTTP-дискриминатор повторён, `compatibility.json` отсутствует, `apps/cli/src/profile-boot.ts:170` подтверждён, размеры client.js сверены. Расхождений с моими первичными фактами нет (одна поправка: путь `profile-boot.ts` — `apps/cli/src/...`, а не `packages/boot/app-boot/src/...`).
- **[G]** Статусы Stage 5 в §1 — заявления корпуса планов (`sub-04-open-work.md:6,12`), не перепроверенный runtime; код кампании после зелёного прогона не менялся (HEAD — docs).
- **[P]** Решение «exact vs range» и «сначала 0.2.1-rc.5 или сразу 0.2.2-rc.5» — за владельцем; W2 фиксирует факты и последствия, не выбирает политику.
