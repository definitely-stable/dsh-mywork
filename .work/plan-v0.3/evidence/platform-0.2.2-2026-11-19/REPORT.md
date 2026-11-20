# Campaign 29 — REPORT (MyWork → DSH 0.2.2-rc.5)

> Написан на диск **до** M3-switch (требование L-04/поручения владельца); после switch дополняется append-only
> разделами P-24/M4. Приёмка — за владельцем. Статусы срезов — `READY_FOR_REVIEW`/`BLOCKED`, не «PASS».
> **Граница:** кампания закрывает миграцию и её доказательства; **Stage 5 не закрыт** (T05-остаток, T09-границы,
> T10, T17 и др. — см. §10).

- **Кампания:** 29; план — [29-PLATFORM-0.2.2-ALIGNMENT](29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md);
  решения — [DECISIONS.md](evidence/platform-0.2.2-2026-11-19/DECISIONS.md) (D-01…D-10 делегированы владельцем
  2026-11-19, E-01…E-05, L-01…L-07).
- **База:** ветка `stage5/board-surface`, старт `e990018` (2026-11-19). Кампанийные коммиты: `838ee9e`, `de568f2`,
  `a5a0a61`, `d31d411`, `bca7e4c`, `40c815e`, `62187cf`, `d03f21d`, `a9d4776`, `727ea4`…, `6147585`, `c07ed24`,
  `96fac83` и последующие (см. `git log`). Продуктовый код М1/М2 менялся только в рамках срезов ниже.
- **Цель:** DSH `0.2.2-rc.5` @ `9c2670d3bce5275e0d1610272958121af87787bb` (npm `next`), диапазон
  `engines.dsh ^0.2.2-rc.5`; exact-пин — только CLI CI/staging.
- **Дата отчёта:** 2026-11-20 (Asia/Yekaterinburg).

## 1. Что сделано по milestone

| Milestone | Срезы | Итог | Evidence |
|---|---|---|---|
| M0 — цель и гейты | P-01…P-08 (+довариант P-12) | единый `scripts/dsh-target.mjs`; манифесты `^0.2.2-rc.5` и версия 0.2.0; verify-гейты переписаны на реальный admission и подключены npm+CI; CI exact-пин + проверка против single source; negative-control Node 22 сохранён; citation-гейт перенацелен; focused 41/41; независимое **V-M0 PASS WITH FINDINGS** (1 MAJOR закрыт `tests`-фиксом task-23, MINOR/NIT — task-24) | `p01`…`p08`, `m0-summary.md`, `verification/m0-review.md`, `p03-p04-delta-vm0.md`, `p05-p07-delta-vm0.md` |
| M1 — совместимость/рантайм | P-09…P-16 | отдельный checkout 0.2.2 + full build (10/10 gates, 371 client artifacts) + clean boot; compat-матрица 22 вердикта (7 refused/1 tested/3 untested ×2); host-contract 17 швов → найден **D-1** (удалён `sessionController.inspect`) и закрыт типизированным fallback на `sessionQuery.observeSession`; Cordis 4.1.0; E-03 preflight/loud degradation + web fail-state контракт; i18n-политика 8 локалей; **полный канонический гейт exit 0, 2707/2707, 0 fail/skip, ~23 мин**, поймал и закрыл 2 дефекта (boundary import; fixture manifest) → **V-M1 PASS WITH FINDINGS** (MAJOR teeth закрыт, delta: **FIXES VERIFIED**) | `p09-dsh-build/`, `p10`, `p11`, `p12`, `p13`, `p14`, `p15-gate.*`, `verification/m1-review.md`, `m1-delta-review.md` |
| M2 — staging и приёмка | P-17…P-22 | инвентарь 29 записей + D-04 решения; изолированный staging home + backup; repack 0.2.0 tarballs; staged install/boot: оба бандла активны, no skipped, `runtime.registered=true`, preflight non-refused; **ordering inversion F-17-1** (mount до appReady) найден и исправлен `ctx.inject`; **F-17-2** stale subagent rows re-target; **F-20-1** (raw `ctx.sessions` на Cordis 4.1.0) найден fake-model rehearsal и исправлен; **P-19 ACCEPTANCE PASS** (16 checks: 15 PASS + 1 INFO, 0 mandatory failures, 0 token leaks; re-probe на repack3 PASS); **P-20 rehearsal completed** (2 запроса/6, 28 tokens, tool executed, sentinel; proved orchestration/sizing/budget/tool); **P-21 rollback drill** — см. §3; P-22 freeze — см. §4 | `p17-*`, `p18-repack.md`, `p19-staging/ACCEPTANCE.md`+`probe4.json`, `p20-canary.md`, `p21-rollback-drill.md`, `cutover/PRE-CUTOVER-REPORT.md` |
| M3 — cutover | P-23/P-24 | выполняет detached worker по финальному скрипту (валидированный staging profile + pinned Node + auto-rollback); результат — §5 (append-only) | `cutover/` |
| M4 — экосистема/закрытие | P-25…P-34 | Tier2: fail-state render в панели (task-36/`4f7fd0f`), preflight/product hardening, plugin-market index, sessionQuery diagnostics, UI borrows; Tier3 ADR/спайки; P-33 triage; финальный gate + независимое ревью — план/статус §6 | `p25p28-ui.md`, `p33-triage-prep.md`, backlog, финальные evidence |

## 2. Ключевые доказательства (сводка)

1. **Единый источник цели:** `scripts/dsh-target.mjs`; enforcement-тесты (`dsh-target`, `dsh-gates-wiring`, `ci-pins`,
   `plan-citations-gate`, `cordis-pins`, ripple) — мутации «вернуть старый пин / убрать вызов гейта / убрать required»
   краснят; M0-fix после V-M0 делает это проверяемым.
2. **Полный гейт на pinned Node 24.22.1:** `GATE_EXIT=0`, **2707/2707 pass, 0 fail/cancelled/skipped**, typecheck 15/16
   projects, build 15 пакетов, smoke 14/14, citation PASS (`scope=full`, `target=repository|checkout`), ledgers PASS
   (56 карточек, 0 mismatch). Форма запуска F-02/L-03: pinned Node первым в PATH + shell-free `pnpm.cmd` шим +
   explicit `pnpm.mjs` + `npm_execpath` + TEMP вне репо (иначе nested `runPnpm` падает на сломанном PATH-shim).
3. **Точный target:** checkout `9c2670d3…`, clean, install --frozen-lockfile exit 0, `pnpm run build` 10/10 gates
   (0.2.2), 371 client artifact, 4 canary SHA256, clean sdk-minimal boot exit 0; рабочий checkout/live/staging не тронуты.
4. **Совместимость:** 22 admission-вердикта из реального кода checkout: refused 7 (вкл. старый `0.2.1-rc.5`), tested
   `0.2.2-rc.5`, admitted-untested 3 (policy, не evidence); self-referential копии admission нет.
5. **Runtime-конформность:** D-1 (`inspect` удалён) закрыт fallback + lease dispose + typed refusal; F-17-1 ordering;
   F-20-1 inject-less service read; каждый — с регрессией и мутацией.
6. **Staging acceptance:** HTTP-матрица на изолированном home: exact MyWork routes → MyWork JSON envelope; SSE
   `text/event-stream` retry/data; control `/api/nonexistent` generic 404; foreign Host/Origin → 403 MyWork JSON;
   missing auth → 401 MyWork JSON; oversized body → 413; moves GET → 405 allow POST; LAN explicit bind; optional
   decisions/attention routes mounted. 0 секретов/токенов в evidence.
7. **P-20 rehearsal:** production path `AttemptRunPort→DshAgentRuntime` на fake `llm-replay` (zero provider I/O):
   completed, 2/6 requests, 28 tokens, metered 11 874 (+8k margin), wall<180 s, tool реально исполнен, sentinel создан;
   честно: NOT provider behavior/SQLite-checkpoint/scheduler/usefulness.
8. **P-21 rollback drill:** финальный результат — `p21-rollback-drill.md` (см. §3); rollback восстанавливает профиль/
   launcher по hash, old runtime отвечает, live-хеши/листенер не меняются; downtime оценка из drill.
9. **Независимые ревью:** V-M0 (PASS WITH FINDINGS → MAJOR/Minor/NIT закрыты, delta), V-M1 (PASS WITH FINDINGS →
   MAJOR закрыт, delta **FIXES VERIFIED**); V-M2/M3 и финальное — §6.
10. **Гигиена:** 0 version-exemptions MyWork; статусы evidence — READY_FOR_REVIEW/BLOCKED; исторические evidence не
    переписывались (plan 29 — только additive R29-REV-1/2); секретов в отчётах нет; live профиль изменён только
    M3-процедурой (quarantine/backup), что и есть предмет P-23.

## 3. P-21 rollback drill — итог

**PASS**, drill id `P21-DRILL-20261120-033652` (repack3): switch PASS (stop→target verified 19.1 s, profile
install 17.4 s), Verify PASS (target checkout в listener chain, no silent-skip, MyWork JSON route, profile hashes
== marker, state dirs no-loss), rollback PASS 11 s (quarantine rename, launcher restored byte-for-byte, old server,
old baseline 401/401, hashDrift=[]), Recover PASS 10.5 s (worker-died parity), auto-rollback PASS 40.6 s
(boot-breaking bundle injection), wrong-HEAD/corrupt-marker refusals до stop; hash-equality 12/12, zero ops
(15 таблиц=0), live (PID 6796)/staging не тронуты. Drill нашёл и закрыл D-1…D-6 в финальном скрипте.
Evidence: `p21-rollback-drill.md`, `cutover/P21-DRILL-RESULTS.json`, `cutover/cutover.ps1` (`496f23c4…`).

## 4. P-22 freeze — итог

Pre-freeze snapshot 1 919 файлов/689 MB + SHA256-манифест + restore-check (`controller.sqlite` equal=True);
live baseline hashes (`dsh.cmd DFBDA4D5…`, profile patch `10EC336D…`, listener PID 6796); staging server
остановлен identity-check (LAN 3080 снят); validation marker v1 SHA256 `28AE8D7C…` признан frozen consumer
(`-Phase Status`: ready, errors=[]); окно простоя **≤120 s** (switch 19–27 s, auto-rollback worst ~41 s);
REPORT/evidence записаны на диск до switch; owner-инструкции — `cutover/POST-SWITCH-OWNER-NOTES.md`.
Evidence: `p22-freeze.md`, `cutover/PRE-CUTOVER-REPORT.md`.

## 5. M3 — cutover и post-cutover

**SWITCH PASS** (2026-11-20 03:55 +05): detached worker (Task Scheduler) остановил старый GUI (PID 6796) →
quarantine старого профиля/лаунчера → установил validated staged profile (repack3, marker `28AE8D7C…`) →
заменил launcher (pinned Node 24.22.1 + target checkout) → запустил 0.2.2 → Verify PASS. **Downtime 22.4 s**;
registry `cutover:true`. Новый live: `http://192.168.31.246:3080`, PID 27264, pinned Node 24.22.1, профиль
12 bundles (MyWork 0.2.0 tarballs `2C5E7A11…/9E3729C1…`), 0 skipped bundles, live profile hashes == marker.
Post-cutover live probe: PASS 16 checks (15 PASS + 1 INFO control; MyWork JSON exact routes, SSE, fences, limits, LAN bind), 0 mandatory failures;
полный канонический гейт P-24 — см. `p24-gate.log`/`p24-post-cutover.md`. Откат: `-Phase Rollback -OwnerApproved`
(quarantine+backup сохранены; retention до P-24+7 дней). R-1 residuals (8) — owner-visible.
Артефакты: `cutover/P23-switch-result.json`, `P23-verify-report.json`, `P23-registry.json`, `P24-live-probe.json`,
`p24-post-cutover.md`; P-21 drill — `p21-rollback-drill.md`.

## 6. M4 — ecosystem close

- **P-25 (Tier2):** структурированный host-preflight получил стабильные class-коды и канонический `DiagnosticReport`
  (`host.preflight` + `host.preflight.class:<code>`), доступный через doctor/service и structured event; untested =>
  warning, refuse => error. **P-27:** opt-in `sessionQueryDiagnostics` (default false; off => 0 обращений; on => только
  read-only `listSessions` c таймаутом, typed refuse `SESSION_QUERY_UNAVAILABLE|LISTING_UNAVAILABLE|READ_FAILED`).
  Evidence `p25-p27.md`; focused 78/78; мутации red/restore.
- **P-28:** fail-state render+retry (`4f7fd0f`) + SSE reconnecting-vs-error banner, apply-guard (aria-busy/disable),
  semantic root `data-mw-*`; focused 165/165 + ui-attributes allowlist приведён в соответствие (task-50); браузерная
  приёмка — owner. Evidence `p28-ui-borrows.md` (P-28 honest partials закрыты полностью).
- **P-26 (draft):** `docs/plugin-market/index.json` (format 1, 2 бандла, version 0.2.0, engines.dsh `^0.2.2-rc.5`,
  source git @ кампанийный commit) + README + structural test; публикация НЕ выполнялась (D-08, отдельное решение).
  Evidence `p26-p33.md`.
- **P-33 (applied):** 17 textual R-* размечены (6 FIX-IN-P-33, 9 HISTORICAL, 2 CLOSED-SUPERSEDED), 12 runtime —
  6 closure-маркеров (R-72/79/80/81/82/83) + R-85 вне этих 12; 6 `trigger not observed` (не закрыты); stale status-блоки получили одну актуальную
  строку (кампания 29; **Stage 5 не закрыт**: T05-остаток/T09-границы/T10/T17), append-only (R29-REV-3).
- **P-29/P-30/P-31 (Tier3 ADR, Proposed, не adopted):** subagent transport (borrow semantics, keep MyWork durable
  attempt runtime), board feed (keep revisioned snapshot+SSE, Tyrpert deferred), hosted forge/worktrees/team-run
  (deferred, archive-cleanup risk документирован). `docs/decisions/ADR-029..031`.
- **P-24/P-34:** cutover runtime-приёмка — live probe 16 checks PASS (15 PASS + 1 INFO), 0 mandatory, no skipped, profile==marker; финальный полный гейт
  P-34 на frozen HEAD — см. `p34-gate.log`/`p32-p34.md` (авторитетный; P-24 mixed-tree run зафиксирован как
  невалидный tree-гейт, его 2 реальных падения исправлены task-49/50).
- **Финализация:** `OWNER-PACKAGE.md` (что принять/решить/как проверить/откат), `BACKLOG.md` (14 строк, включая
  taskgraph-adapter BL-09, publication BL-10, ADR BL-11, runtime-trigger R-* BL-14), независимое финальное ревью —
  `verification/final-review.md`.
- **Не закрыто и не заявляется:** Stage 5 (T05-остаток/T09/T10/T17 и др.), production-полезность/p95, будущие 0.2.x,
  включение taskgraph-адаптера (board tasks на live), публикация plugin-market.

## 7. Backlog/ограничения

- Открытые NIT — `BACKLOG.md` (например BL-01 guard не проверяет ctx.effect; BL-05 residual entry points R-1;
  BL-06 retention/ACL; BL-07 tag provenance offline).
- Границы: браузерная/визуальная приёмка GUI headless не проверена (только HTTP/HTML/юниты); callable-level
  seam-вызовы в staging — P-19/P-24 уровень; upstream-тег dsh-v0.2.2-rc.5 offline (SHA-совпадение с TARGET_COMMIT).
- Окружение: системный Node 26.13.0 не используется для гейтов/launcher'а; corepack отсутствует; рабочий GUI
  исторически на 0.2.0-rc.2 — cutover устраняет это (M3).

## 8. Evidence index (каталог кампании)

`.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/`:
`DECISIONS.md`, `m0-summary.md`, `p01`…`p08`, `p09-dsh-build/`, `p10`, `p11`, `p12`, `p13`, `p14`, `p15-gate.*`,
`p17-*`, `p18-repack.md`, `p19-staging/`, `p20-canary.md`, `p21-rollback-drill.md`, `p25p28-ui.md`,
`p33-triage-prep.md`, `verification/m0-review.md`, `verification/m1-review.md`, `verification/m1-delta-review.md`,
`BACKLOG.md`, `cutover/` (PRE-CUTOVER-REPORT, pre-freeze-evidence, pre-freeze-snapshot manifest, финальные скрипты,
worker logs, manual recovery). Историческая база — `.work/analysis/2026-11-19/` (W1/W2/W3/W5/W6), `.work/reports/`.

## 9. Границы отчёта

Этот REPORT — evidence кампании, не приёмка. Все статусы — `READY_FOR_REVIEW`/`BLOCKED`; «PASS» в тексте относится к
вердиктам независимых ревью (V-M0/V-M1/V-M2-M3) или к exit-кодам гейтов, а не к принятию работы владельцем.
