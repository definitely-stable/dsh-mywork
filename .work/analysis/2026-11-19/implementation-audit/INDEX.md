# INDEX — W2: аудит реализации MyWork и реальный статус гейта (2026-11-19)

Каталог: `.work/analysis/2026-11-19/implementation-audit/`. Отчётный язык — русский; якоря — `file:line` / `tag:path`.
Уровни: **[C]** подтверждено первоисточником, **[R]** риск/вывод из кода без прямого runtime-лога, **[G]** пробел/не подтверждено, **[P]** предложение, **[H]** историческое.

## Карта файлов

| Файл | Содержимое |
|---|---|
| `REPORT.md` | Decision-grade сводка: состояние реализации, surface, deployment truth, гейт, риски, что менять до 0.2.2-rc.5 |
| `01-api-surface.md` | Все швы DSH, которые реально использует MyWork: манифесты, ctx-сервисы, client-слоты, tool/locale/config, матрица «что сломает 0.2.2» |
| `02-runtime-deployment.md` | Живой GUI vs исходники vs packed tarball'ы vs установленный профиль vs staging; механизм bundle-skip; что сделает cutover |
| `03-gates.md` | Реальный прогон `pnpm run check` под pinned Node 24.22.1: все шаги, цифры, длительности, артефакты, что не запущено |
| `04-open-work.md` | Канонический открытый объём Stage 5 (интеграция `sub-04-open-work.md`, спот-верифицировано) |
| `05-fragility-rank.md` | 15 ранжированных рисков (вероятность×импакт), с разделением «0.2.2» vs «any version» |
| `sub-04-open-work.md` | Полный инвентарь T01–T22 / 30 открытых R-* / кампании 25–28 (автор — Lead-субагент, интегрирован мной) |
| `sub-06-version-pins.md` | Полная инвентаризация пинов: 24 сайта DSH-таргета в 12 файлах, «беззубые гейты», must-touch list (автор — Lead-субагент, интегрирован) |
| `sub-02b-live-mount-probe.md` | Живой профиль: по-бандловый вердикт mount + HTTP-дискриминатор (plain 401 vs JSON-конверт) (автор — Lead-субагент, спот-верифицирован: HTTP-проба повторена, `compatibility.json` отсутствует, `profile-boot.ts:170` подтверждён) |
| `gate-check.log` | Полный лог зелёного гейта (278 742 байт, 3105 строк, `GATE_EXIT=0`) |
| `gate-check-env-refusal.log` | Отказ гейта при штатном `node` v26.13.0 (окруженческое доказательство) |
| `verify-dsh-compatibility.log` | `DSH compatibility: PASS (12 verdicts)` против staging 0.2.1-rc.5 |
| `admission-matrix.log` | Матрица admission: обе реализации × source/installed манифесты × 6 версий DSH |
| `.tmp/checks/29620/*.log` | Пошаговые логи гейта (runtime/typecheck/build/smoke/tests/plan/ledgers) |

## 15 главных находок

1. **[C] Код и гейт зелёные**: HEAD `e990018` проходит полный `check` — **2630/2630 tests, 0 fail/skip, exit 0** (24 мин под pinned Node 24.22.1), typecheck 15/15, build 15, smoke 14/14, plan-citations PASS, ledgers PASS. → `REPORT.md` §4, `03-gates.md`.
2. **[C] Штатный запуск гейта на этой машине отказывает**: default `node` = v26.13.0, `check-runtime.mjs` требует 24.22.1 → `exit 1` до сборки; рабочий Node 24.22.1 есть только как бандл Codex/WindowsApps. → `03-gates.md` §1, `gate-check-env-refusal.log`.
3. **[C] Живой GUI — старый DSH**: сервер PID 37604 на `127.0.0.1:3080` запущен 19.11 01:55:51 из checkout'а A (`dsh-v0.2.0-rc.2`=`639ed01539`) через `tsx`, Node 26.13.0; профиль `C:\Users\Dmitry\.dsh\profiles\web`. → `02-runtime-deployment.md` §2.
4. **[C] В живом GUI MyWork фактически не работает, и это тихо**: старый хост читает только `peerDependencies`; `@dsh-mywork/controller` (peer exact `0.2.1-rc.5`) → **bundle silently skipped** (`skipping profile bundle …` только в stderr, `profile.ts:666-683,118-121`), patch не применяется → нет `myworkController` и всех `/api/mywork/v1/*`; `@dsh-mywork/web` (старый range) допущен → «мёртвая» панель. HTTP-дискриминатор: `/api/mywork/v1/board/snapshot` отдаёт plain `401` без `content-type`, идентично несуществующему пути (fence контроллера дал бы JSON-конверт). → `02-runtime-deployment.md` §3, `sub-02b-live-mount-probe.md`.
5. **[C] Установленные пакеты разъехались с исходниками**: live controller — сборка 07.11 (`lib/index.js eec9252e…`), текущий tarball 09.11 (`3da1c6bf…`), lock держит старую integrity `uHn5ZRND…` ≠ `wIbUp…`; live web — старый range-манифест, source — exact-pin. → `02` §2.
6. **[C] Cutover не выполнялся**: `migration-registry.json` `"cutover": false` (02.11, target `b830ec950`); live profile с 02.11 дрейфанул (hash `package.json`/lock не совпадают), staging-home пинит другие версии сторонних плагинов. → `02` §2, §4.
7. **[C] Exact-пин `0.2.1-rc.5` — блокер 0.2.2**: по реализации 0.2.1-rc.5 `engines.dsh` решает один и отвергает всё, кроме ровной версии; обе реализации в матрице дают DENY для 0.2.2-alpha.2/rc.1/rc.5. → `admission-matrix.log`, `02` §3, `05` #1.
8. **[C] Самый сильный verification-скрипт — orphan**: `verify-dsh-compatibility.mjs`/`verify-dsh-build.mjs` не вызываются ни npm-скриптом, ни CI, ни тестами; я запускал вручную → PASS (12 verdicts). Устаревание silent. → `03-gates.md` §3, `sub-06-version-pins.md` §3.
9. **[C] 24 сайта DSH-таргета в 12 файлах, все exact-string**: манифесты, `.github/workflows/ci.yml:203`, `README.md:423`, 4 тест-литерала, оба verify-скрипта, `check-plan-citations.mjs:62,65,368,370`, `pnpm-workspace.yaml:9`. → `sub-06-version-pins.md` §1–2, §5.
10. **[C] CI-гейт цитат self-referential**: без `--dsh-checkout` сверяет доку с собственной константой (`check-plan-citations.mjs:62,65,194-212`; CI запускает без чекаута) → «согласованная» правка пина+доки всегда зелёная. → `sub-06-version-pins.md` §3.
11. **[C] Швы MyWork — структурные копии внутренних сервисов DSH**: `sessionController` (inspect/resolveAgent/create/list/selectModel/prompt/cancel/follow), `agents`, `commands`, `llm`, `webServer.register`, `connection.requestRejection`, `tokenMeter.measure`, `tools.register`, client `slots`/`locale`/`dsh-client-store`/`window.__ModuleLoader__`. → `01-api-surface.md` §2, §4.
12. **[C] Прямых импортов платформы мало**: `@deepseek-ai/cordis` (9), `@deepseek-ai/dsh-client-store` (5), по 1 — `dsh-home-paths`, `host-product-telemetry-otel`, client-ui-* (только типы/сборка). Бóльшая часть сопряжения — строки сервисов и манифесты. → `01` §0.
13. **[C] Платформенные storage/checkpoint/schedule/subagent/workflow/goal/plan/todo/memory/session-query/typert/deliverables/hooks НЕ используются**; своё SQLite через `node:sqlite`, свой memory-native, свои SSE-маршруты. → `01` §5.
14. **[C] Открытый объём Stage 5**: T05 (полностью), T09 — 5 границ (ADR028:403 no-worktree, non-diff review, verification-name evaluator, expiry re-request, HTTP/CLI publish), T10 GUI published evidence/deep link, T17 aggregation, 30 открытых R-* реестра §16; Stage 5 не закрыт. → `04-open-work.md`.
15. **[C] Дефекты корпуса плана**: README:3 устарел относительно `24:34`; «полный T09» закрыт/открыт одновременно; гейт кампании 25 был честным `exit 1` (2375 PASS/1 ENV failure); B-37 «частично» в readiness — состояние до T08. → `sub-04-open-work.md` §7, интегрировано в `04-open-work.md`.

## Ограничения этого аудита

- **[G]** Прямой строки `skipping profile bundle` из живого stderr нет (stderr запущенного из `cmd.exe` сервера не сохраняется); по-бандловый вердикт держится на коде старого хоста + установленных манифестах + матрице admission + HTTP-дискриминаторе. Рекомендация — сохранять stderr при следующем cutover.
- **[C]** Все три Lead-файла (`sub-04`, `sub-06`, `sub-02b`) прочитаны, спот-верифицированы и интегрированы; расхождений с моими первичными фактами нет (одна поправка пути `profile-boot.ts` → `apps/cli/src/profile-boot.ts:170`).
- **[G]** Статусы Stage 5 — заявления корпуса планов (`sub-04-open-work.md:6,12`), код кампании не перепроверялся; продуктовая правка после зелёной кампании отсутствует (HEAD — docs-коммит).
- **[G]** Live GUI не инспектировался: HTTP 401 без браузерного токена; профиль/credentials не трогались.
- **[G]** Делегирование субагентов в моей сессии недоступно (harness depth cap=1), поэтому все слайсы, кроме двух Lead-файлов, выполнены сольным статическим анализом + исполняемыми проверками.
