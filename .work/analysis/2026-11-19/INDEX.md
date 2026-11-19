# Анализ 2026-11-19 — карта доказательств кампании 29

Кампания: [план 29 «Корректировка MyWork под DSH 0.2.2-rc.5»](../../plan-v0.3/29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md). Срез: 2026-11-19; MyWork HEAD `e990018` (ветка `stage5/board-surface`). Все отчёты — read-only исследования: продуктовый код, живой профиль, рабочий launcher и staging не изменялись.
Уровни доказательности: `[C]` подтверждено кодом/прогоном, `[G]` пробел, `[R]` риск, `[P]` предложение/не проверено, `[H]` историческое.

## W1 — Платформа DSH 0.2.1-rc.5 → 0.2.2-rc.5

| Файл | Содержание | Статус |
|---|---|---|
| [platform-delta/REPORT.md](platform-delta/REPORT.md) | решение-grade синтез: сводная таблица изменений, compat/admission, «что не изменилось», persistence, варианты политики | готов |
| [platform-delta/INDEX.md](platform-delta/INDEX.md) | карта + 15 главных находок с анкорами | готов |
| [01-upgrade-guides.md](platform-delta/01-upgrade-guides.md) | 48 новых + 14 backfill гайдов, классификация | готов |
| [02-compat-admission.md](platform-delta/02-compat-admission.md) | `engines.dsh` решает один, exact/range, bundle skip, Node floor | готов |
| [03-plugin-boot-cordis.md](platform-delta/03-plugin-boot-cordis.md) | Cordis 4.1.0, Loader/Include journal, app-boot, presets | готов |
| [04-host-services.md](platform-delta/04-host-services.md) | карта фактического потребления ctx-сервисов + изменения по seam'ам | готов |
| [05-client-web.md](platform-delta/05-client-web.md) | клиентские слоты/локали/boot-audit/opportunity | готов |
| [06-persistence-session.md](platform-delta/06-persistence-session.md) | формат сессий same-version, ограничение rollback | готов |
| [07-capabilities-new.md](platform-delta/07-capabilities-new.md) | официальные 0.2.2-примитивы: ADOPT/BORROW/KEEP-OWN/RETIRE | готов |
| [sub-05-client-web.md](platform-delta/sub-05-client-web.md), [sub-07-new-capabilities.md](platform-delta/sub-07-new-capabilities.md) | сырые срезы Lead-субагентов, проверены владельцем W1 | готов |

Теги: `analysis-dsh-v0.2.1-rc.5` = `b830ec950` (2026-10-29) → `analysis-dsh-v0.2.2-rc.5` = `9c2670d3` (2026-11-18).

**Delta-документ кампании (P-05):** [02-PLATFORM-DELTA-0.2.2-rc.5.md](../../plan-v0.3/02-PLATFORM-DELTA-0.2.2-rc.5.md) — выбор цели `0.2.2-rc.5` и проверяемые следствия дельты W1 (upgrade-guides/breaks/changes/no-change/persistence, с анкорами); positive control citation-гейта.

## W2 — Текущая реализация MyWork и deployment truth

| Файл | Содержание | Статус |
|---|---|---|
| [implementation-audit/REPORT.md](implementation-audit/REPORT.md) | синтез: поверхность DSH-связей, deployment truth, гейты, фрагментация, риски | готов (W2 complete; gate exit 0, 2630/2630) |
| [01-api-surface.md](implementation-audit/01-api-surface.md) | полная карта ctx-сервисов/манифестов/слотов с file:line | готов |
| [02-runtime-deployment.md](implementation-audit/02-runtime-deployment.md) | живой GUI `0.2.0-rc.2`, молчаливый skip controller, дрейф tarball/lock/staging | готов |
| [03-gates.md](implementation-audit/03-gates.md) | полный gate (pinned Node 24.22.1), totals, артефакты | готов: exit 0, 2630/2630, 0 fail/skip |
| [04-open-work.md](implementation-audit/04-open-work.md) | инвентарь открытых T01–T22 и 30 R-* | готов |
| [05-fragility-rank.md](implementation-audit/05-fragility-rank.md) | ранжированные риски хрупкости | готов |
| [sub-04-open-work.md](implementation-audit/sub-04-open-work.md) | сырой инвентарь открытых работ (Lead-субагент) | готов |
| [sub-06-version-pins.md](implementation-audit/sub-06-version-pins.md) | 24 сайта цели в 12 файлах; «зубы без челюсти»: скрипты-сироты, самореферентный citation-гейт | готов |
| [sub-02b-live-mount-probe.md](implementation-audit/sub-02b-live-mount-probe.md) | прямая проба live-монтажа: controller тихо пропущен, web мёртв, HTTP-дискриминатор 401 | готов |
| [gate-check.log](implementation-audit/gate-check.log), [gate-check-env-refusal.log](implementation-audit/gate-check-env-refusal.log), [admission-matrix.log](implementation-audit/admission-matrix.log), [verify-dsh-compatibility.log](implementation-audit/verify-dsh-compatibility.log) | сырые логи прогонов | готовы |

## W3 — Экосистема: аналоги и официальные примитивы

| Файл | Содержание | Статус |
|---|---|---|
| [ecosystem/REPORT.md](ecosystem/REPORT.md) | аналоги vs дополнения, ADOPT/BORROW/KEEP-OWN/RETIRE, differentiation | готов |
| [ecosystem/INDEX.md](ecosystem/INDEX.md) | карта + 16 top findings | готов |
| [01-installed-plugins.md](ecosystem/01-installed-plugins.md) | установленные плагины live vs staged, линзы совместимости | готов |
| [02-official-capabilities.md](ecosystem/02-official-capabilities.md) | официальные пакеты/бандлы 0.2.2: CONSUME/WRAP/KEEP-OWN/IGNORE | готов |
| [03-community.md](ecosystem/03-community.md) | публичные аналоги (GitHub/npm/каталог 11 949 плагинов) | готов [P] |
| [04-ui-patterns.md](ecosystem/04-ui-patterns.md) | linxin task-board vs MyWork board: COPY/AVOID/KEEP-OWN | готов |
| [05-recommendations.md](ecosystem/05-recommendations.md) | A1–A9 ADOPT, B1–B13 BORROW, C1–C10 KEEP-OWN, D1–D6 RETIRE | готов |
| [sub-01-installed-plugins.md](ecosystem/sub-01-installed-plugins.md), [sub-03-community.md](ecosystem/sub-03-community.md), [sub-04-ui-patterns.md](ecosystem/sub-04-ui-patterns.md) | сырые срезы Lead-субагентов | готовы |

## W5 — Независимая проверка плана (red-team)

| Файл | Содержание | Статус |
|---|---|---|
| [verification/REVIEW.md](verification/REVIEW.md) | W5 REVIEW: PASS WITH FINDINGS (18 находок); W6 delta: 13 закрыто полностью, 5 частично (R-01…R-07) — остатки внесены в план; итоговый вердикт | готов |
| [verification/INDEX.md](verification/INDEX.md) | карта + верхние находки | готов |

Известные косметические расхождения (не блокируют): W2 03-gates указывает 3105 строк `gate-check.log`, фактически 3118 при том же размере (F-18, методика подсчёта `\n`).

## Как читать

1. Для решений — план 29 §1/§5 и три REPORT.md.
2. Для проверки фактов — соответствующий срез (`tag:path:line` для платформы, `file:line` для MyWork, URL для внешнего).
3. Для воспроизведения — логи в `implementation-audit/`; команды записаны в шапках отчётов.
4. Документ не заменяет приёмку: «прочёсан» ≠ «смонтирован». Runtime-доказательства появились только после staging (план 29, P-17…P-24).
