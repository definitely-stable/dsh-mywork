# OWNER PACKAGE — кампания 29 (MyWork → DSH 0.2.2-rc.5), статус READY_FOR_REVIEW

> Приёмка принадлежит владельцу. Ниже — что принято по факту, что осталось решить владельцу, как проверить и как
> откатиться. Все статусы срезов — `READY_FOR_REVIEW` (не PASS). Публикация/release **не выполнялись** (D-08).

## 1. Итог (одним абзацем)

MyWork переведён на DSH **0.2.2-rc.5** (@ `9c2670d3…`): единый источник цели и гейты (M0), полная совместимость и рантайм-
конформность на точном checkout + полный гейт 2707/2707 (M1), staging-профиль и приёмка (M2), **cutover live-GUI
выполнен** (M3: switch PASS, downtime 22.4 s, verify PASS, `cutover:true`), экосистемные заимствования Tier2 и ADR
Tier3 оформлены (M4). Live GUI работает на 0.2.2 под pinned Node 24.22.1 по адресу `http://192.168.31.246:3080`;
MyWork-бандлы активны, HTTP-маршруты MyWork отвечают собственным JSON, старый профиль/лаунчер сохранены в
quarantine для отката. **Stage 5 не закрыт.**

## 2. Что принять (артефакты и факты)

| Что | Где / факт |
|---|---|
| План и решения | `.work/plan-v0.3/29-…md` (+R29-REV-1/2/3), `DECISIONS.md` (D-01…D-10, E-*, L-*) |
| M0–M1 evidence | `p01…p08`, `m0-summary.md`, `p09-dsh-build/`, `p10`, `p11`, `p12`, `p13`, `p14`, `p15-gate.*`, `verification/m0-review.md`, `m1-review.md`, `m1-delta-review.md` |
| M2 | `p17-execution.md`, `p17-*`, `p18-repack.md`, `p19-staging/ACCEPTANCE.md` (+probe3/probe4), `p20-canary.md`, `p21-rollback-drill.md`, `cutover/P21-*` |
| M3 | `cutover/PRE-CUTOVER-REPORT.md`, `P23-switch-result.json`, `P23-verify-report.json`, `P23-registry.json` (cutover:true), `P23-switch.log`, `p22-freeze.md`, `p24-post-cutover.md`, `P24-live-probe.json`, `POST-SWITCH-OWNER-NOTES.md` |
| M4 | `p25-p27.md`, `p28-ui-borrows.md`, `p26-p33.md`, `docs/plugin-market/` (draft), `docs/decisions/ADR-029..031`, `verification/m2-m3-review.md`, `verification/final-review.md` |
| Полный отчёт | `REPORT.md` (кампания, границы, evidence index) |
| Backlog | `BACKLOG.md` (открытые NIT/follow-ups) |
| Cutover-ран (immutable) | `C:\DSH-Backups\cutover-20261119-rc5\cutover-20261120-035313\` (logs/reports/registry/quarantine) |
| Staging | `C:\DSH-Backups\migration-20261119-rc5\` (home/mywork-pack/registry/logs) |

## 3. Что владельцу нужно решить (не входит в кампанию автоматически)

1. **Публикация (D-08).** `docs/plugin-market/index.json` — **draft**, не опубликован; публикация/release — отдельное
   поручение. В индексе `source: git` на кампанийный commit; при публикации заменить на npm source/publishTimestamp.
2. **R-1 residual entry points.** Старые способы запуска (`cmd /k pnpm --dir C:\Reposit\deepseek-harness\deepseek-harness dsh web`,
   desktop/Chrome shortcuts) после cutover не использовать — они поднимут старый runtime. Новый старт:
   `cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"`. Ярлыки не изменялись cutover'ом; их перенацеливание/удаление — решение владельца.
3. **Taskgraph/board backend.** Live-профиль принят без taskgraph-адаптера: `/api/mywork/v1/board/snapshot` отдаёт
   MyWork envelope с `panelState:"unavailable"` (честная деградация, не пустая панель). Включение адаптера (beads/board backend) — отдельное решение; до него board не показывает задачи.
4. **Tier3 ADR (P-29…P-31).** Все три — `Proposed`, не adopted: subagent transport (borrow semantics, keep MyWork runtime),
   board feed (keep snapshot+SSE, borrow watermarks), hosted forge/worktrees/team-run (deferred с guards; archive-cleanup
   может удалять чистые checkout). Принятие/отклонение — owner decision.
5. **Quarantine retention.** Старый профиль/лаунчер и state-backup хранятся до P-24 + ≥7 дней, не автоудаляются;
   удаление — отдельное owner-решение после проверки, что откат больше не нужен (650 MB+).
6. **P-28 deferred UI** (SSE reconnecting indicator — сделан; apply-guard — сделан; semantic data-* — сделан; но
   браузерная/визуальная приёмка — за владельцем) и прочие NIT — `BACKLOG.md`.
7. **Stage 5:** не закрыт; остаточный backlog T05/T09/T10/T17 — см. `p33-triage-prep.md`/`p33` маркеры.

## 4. Как проверить (owner smoke)

1. Открыть GUI: `http://192.168.31.246:3080/` (токен — из cutover-рана `cutover-20261120-035313\logs\server.out.log` или из вывода лаунчера (`?token=`)
   в выводе лаунчера). Проверить: MyWork-панель в меню, отсутствие «skipped bundle» в логе, board-состояние
   (ожидаемо unavailable до taskgraph-адаптера).
2. HTTP: `GET /api/mywork/v1/board/snapshot` с cookie → MyWork JSON (`ok`/`error`), `GET /` → HTML 200,
   `/api/nonexistent` → generic 404.
3. Гейт (на машине, copy-paste; форма L-03): задать PATH с pinned Node и шимом `H:\Repo\DSH-MyWork\.tmp\pnpm-launch`, затем
   `& "C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" "H:\.pnpm-store\v11\links\@\pnpm\12.4.2\f6c04c51569ad17329595648978a95bb61c85b87174d5701d9eef91259f69e26\node_modules\pnpm\bin\pnpm.mjs" run check`; ожидается exit 0, ~2746 тестов, 0 fail/skip.
4. Логи: `cutover-20261120-035313\logs\switch.log` (`switch: PASS`), `reports\verify-report.json`, registry `cutover:true`.
5. Записать статус: `git log --oneline -20` (кампанийные коммиты), `git status` (дерево чистое кроме untracked evidence).

## 5. Откат (если нужен)

```
pwsh -NoProfile -ExecutionPolicy Bypass -File "H:\Repo\DSH-MyWork\.work\plan-v0.3\evidence\platform-0.2.2-2026-11-19\cutover\cutover.ps1" -Phase Rollback -OwnerApproved
```
- Recover при неопределённой фазе: `... -Phase Recover -OwnerApproved -CutoverDir <cutover-ран>`;
  manual recovery — `cutover/MANUAL-RECOVERY.md`.
- Откат восстанавливает старый профиль (из quarantine, rename) и launcher byte-for-byte (hash-verified), поднимает
  старый сервер; state-каталоги не удаляются. Drill доказал rollback 11 s и Recover 10.5 s на repack3.

## 6. Границы приёмки

- Браузерная/визуальная приёмка GUI, p95/latency, production-полезность, будущие 0.2.x и полная Stage 5 — **не доказаны**
  этой кампанией и не заявляются.
- Callable-level seam-вызовы на живом GUI проверены в объёме P-19/P-24 (HTTP/assembly/юниты); тяжёлый model-path на live
  не перезапускался (P-20 на тех же tarballs: fake-model completed).
- Статус пакета: **READY_FOR_REVIEW** — приёмка за владельцем.
