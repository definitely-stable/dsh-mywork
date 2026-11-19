# W5/W6 — карта верификации плана 29 (red-team), 2026-11-19

Независимая read-only проверка плана коррекции MyWork под DSH 0.2.2-rc.5 и его доказательной базы. Владелец: `plan-red-team` (task-5 — W5, task-6 — W6 delta).

## Файлы

| Файл | Содержание |
|---|---|
| [REVIEW.md](REVIEW.md) | W5: PASS WITH FINDINGS (4 MAJOR / 11 MINOR / 3 NIT), находки F-01…F-18, ledger 19 утверждений, red-team D-01…D-10. **W6 delta:** статусы 18 находок (§6.1), остатки R-01…R-07 (§6.2). **W6-fix:** все R-01…R-07 FIXED — итог PASS / READY_FOR_REVIEW (§1a, §6.4) |

## Итоговый статус (после W6-fix, план 03:25)

**PASS — READY_FOR_REVIEW.** 18 находок W5 закрыты: 13 полностью + 5 частично в W6-delta; затем **R-01…R-07 — 7/7 FIXED** заявленным diff'ом, перепроверено чтением плана (82 360 B/420 строк, mtime 03:25:07). Контроль: negative-control `ci.yml:88-116`/`peer-gate:60-61` не тронут; DAG 51 ребро/34 узла/ацикличен (P-24→P-33, M4→P-32); `check-plan-citations` PASS/exit 0 (pinned Node 24.22.1, scope=full); `git status` — 0 изменений кода/исходников (только `.work/`); Stage 5 не объявлен закрытым; ссылки резолвятся. Приёмка — за владельцем.

## Остаточные находки

**Нет.** R-01 (MAJOR) — P-04 теперь «negative-control сохранить (P-08/D-06)»; stale-фраза = 0. R-02 — карта владения §7 дополнена (README P-06, pack-idempotent P-02, plan-citations P-05). R-03 — декомпозиция «48 wave-guides + 53 backfill; 303 файла». R-04 — 14 швов c client `slots`/`locale`. R-05 — P-30/P-31 с «Проверкой». R-06 — шапка переформулирована. R-07 — §11 п.5: исключение P-25/P-28 (M4-prep после M1).

## Что подтверждено повторным выводом (19 утверждений W5)

Теги/SHA `b830ec950`/`9c2670d3`; npm `next`=0.2.2-rc.5, `latest`=0.2.2-rc.1; семантика admission (`engines.dsh` решает один, `includePrerelease`, peer-fallback, bundle-skip); точный пин 0.2.1-rc.5 отказывает на 0.2.2; живой GUI = DSH 0.2.0-rc.2 (PID 37604, Node 26.13.0) с молча пропущенным controller (HTTP 401-дискриминатор); гейт GATE_EXIT=0, 2630/2630, 0 fail/skip; 24 пина/12 файлов и orphan-гейты; Node-floor 24.9 с commit `cfb65d3bb2`; Cordis/Loader/Include и удаление `EntryTree.write()`; формат сессий v4 и 8 same-version persistence-change; retired-бандлы в live-профиле; клиентский контракт (slots/defineStore/8 локалей/33 theme-токена); staging/дрейф профиля; tarball≠lock; 15 T / 30 R (17/1/12); экосистемные top-level факты.

## Границы

Полный gate не перезапускался (лог проверен на согласованность); live-профиль и checkout'ы — только чтение; запись только в этой папке; внешние [P]-числа W3 онлайн не перепроверялись.
