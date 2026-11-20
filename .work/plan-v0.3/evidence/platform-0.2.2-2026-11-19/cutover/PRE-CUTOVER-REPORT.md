# M3 — PRE-CUTOVER REPORT (на диске ДО switch)

> **Назначение:** полный отчёт/план cutover, записанный на диск **до** запуска switch (требование L-04 и поручения
> владельца: «запиши на диск полный REPORT/evidence ДО запуска»). Файл фиксирует состояние, решение, процедуру,
> откат и границы; после switch дополняется результатом (append-only). Приёмка — за владельцем.

- **Кампания:** 29, MyWork → DSH `0.2.2-rc.5` (`9c2670d3bce5275e0d1610272958121af87787bb`).
- **Дата составления:** 2026-11-20 ~02:35–03:00 +05. **Исполнитель:** Lead. **Ветка/HEAD:** `stage5/board-surface` @
  кампанийные коммиты (`2f2f8d0`… + P-20/P-21/P-22 evidence; финальный HEAD фиксируется в P-22).
- **Полномочие:** решения D-01…D-10 делегированы Lead'у владельцем 2026-11-19; M3-процедура «подготовить и
  протестировать на staging скрипт + rollback, REPORT на диск, switch через detached-процесс/CLI» — из того же
  поручения. Необратимых действий без проверенного rollback нет.
- **Статус:** `PREPARED` → после P-20/P-21/проверок — `READY_TO_SWITCH`/`BLOCKED` (обновляется в §7).

## 1. Состояние ДО cutover (зафиксировано read-only)

| Объект | Значение / SHA256 | Источник |
|---|---|---|
| Live GUI | PID 6796, `node --import tsx/esm apps/cli/src/bin.ts "web"`, listener `0.0.0.0:3080`; Node системный **26.13.0** | `cutover/pre-freeze-evidence/live-baseline.txt` |
| Live не тронут | `dsh.cmd DFBDA4D5…`, `dsh-web.cmd AE8247A9…`, `dsh-guard.mjs C20A213B…`; profile `package.json 28B78302…`, `cordis.yml C300DCF2…`, `cordis.patch.yml 10EC336D…`, `pnpm-lock 6D2F75A5…`, `pnpm-workspace 8B9122A8…` — совпадают с backup P-17 prep | live-baseline + `p17-staging-decisions.md`/`p17-staging-prep.md` |
| Live данные | sessions 955 файлов/496 MB, storages 951/191 MB, dsh-mywork 2/0.5 MB, task-board 2/0.37 MB, profiles 3982/169 MB; диск C: свободно 54.3 GB | live-baseline |
| Staging (принят) | `C:\DSH-Backups\migration-20261119-rc5\home\profiles\web`, DSH_HOME isolated; listener `192.168.31.246:3080` PID 11392 (accepted staging server; stopped before switch) | P-17/P-19 |
| Staging manifest hashes | `package.json 278857DE…`, `cordis.patch.yml FAA3F6CF…`, `pnpm-lock 937CEE96…` (repack3 install) | live-baseline |
| Tarballs cutover (repack3, HEAD `6147585`) | controller `2C5E7A1155D6FE1A0D6A4043D228C7F58BE3AC9EBC77ED6EBA200CA0CE59535F` (576 532 B); web `9E3729C1048D223A6B9FF3DC9AA5B622CE74641D0DC4F8A48F11EDBE5AB7BB61` (63 687 B). Старые repack2 SHA (`A5FD903A…`) **superseded** | `p18-repack.md` §5, `mywork-pack/SHA256SUMS.txt`, `p19-staging/ACCEPTANCE.md` §5 |
| Staging acceptance | P-19 probe **PASS exit 0**, 16 checks (15 PASS + 1 INFO), 0 mandatory failures, 0 skipped; both MyWork rows active, no skipped bundles, runtime.registered=true, final preflight non-refused | `p19-staging/ACCEPTANCE.md`, `probe4.json` |
| Плагинный набор staging | 12 bundles, 0 exemptions, `cutover:false`; antigravity ACP rows re-targeted (F-17-2), retired/orphan/lanmode/linxin/locale-ru-plugins/dsh-plugin удалены (D-04), обновления: context 0.86.0, auto-continue 0.20.1, catppuccin 0.7.5, misakanet 3.19.0, modsearch 5.10.14, dshmarket 1.73.21 | `p17-staging-decisions.md`, `p17-execution.md`, `p17-f172-subagents.md` |

## 2. Что изменится для владельца (owner-visible)

1. **URL GUI:** после switch профиль биндит **`192.168.31.246:3080`** (explicit LAN, без wildcard) →
   `http://192.168.31.246:3080/?token=…`; `127.0.0.1:3080` перестанет отвечать. Это осознанная security-постура
   (P-19 «concrete LAN address, not wildcard»); вернуть `0.0.0.0` можно отдельным решением после cutover.
2. **Launcher/Node:** live-сервер сейчас на Node 26.13.0 (системный); новый launcher — обёртка с **pinned Node
   24.22.1** (dsh 0.2.2 требует ≥24.9; MyWork принимается на pinned 24.22.1, D-06). Фактический Node launcher'а
   фиксируется в P-24.
3. **Плагины:** удалены из профиля: retired `experimental-agent-team-profile`, `experimental-schedule-bundle`,
   `dsh-plugin` (нет 0.2.2-совместимой версии по cordis 4.1.0), неактивное linxin-семейство + lanmode
   (дублирующий remote-путь), `dsh-locale-ru`/`dsh-locale-ru-plugins` (один locale-путь = dsh-rus); обновлены
   dsh-context/auto-continue/catppuccin/misakanet/modsearch/dshmarket; antigravity ACP-провайдеры сохранены
   (re-target на 0.2.2 insert-форму); `dsh-opencode-go-usage` остаётся GitHub-линией 0.4.0.
4. **Residual entry points (R-1):** старые способы запуска (`cmd /k pnpm --dir C:\Reposit\deepseek-harness\deepseek-harness dsh web`,
   desktop shortcuts) после cutover использовать НЕЛЬЗЯ — они поднимут старый runtime/профиль. Новый старт —
   `cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"` (обёртка обновляется cutover-worker'ом). Owner должен
   обновить/удалить старые ярлыки самостоятельно; старые файлы сохраняются в quarantine.
5. **Cutover однонаправленный** (persistence: subagent catalog v3 / team ownerName не читаются старыми релизами) —
   rollback возможен, пока такие сессии не созданы; снапшот и quarantine подготовлены заранее.

## 3. Процедура switch (detached worker; выполняется не из этого процесса)

1. **Проверка preconditions** (§7): все зелёные, иначе worker отказывает ДО любых записей.
2. **Остановка писателей:** identity-verified stop по listener `0.0.0.0:3080` (PID 6796) — проверка command line,
   затем graceful stop; staging server (PID 11392) останавливается отдельно до switch (P-22).
3. **Quarantine + backup:** live `profiles\web` → quarantine (rename, не удаление); критичные манифесты +
   data-каталоги (sessions/storages/dsh-mywork/task-board) — robocopy + hash manifest; registry до switch.
4. **Atomic swap:** staged validated profile `C:\DSH-Backups\migration-20261119-rc5\home\profiles\web` → live path
   (hash-verify); launcher `dsh.cmd`/`dsh-web.cmd` → target-обёртка (pinned Node + target checkout).
5. **Start target 0.2.2** detached (source CLI, pinned Node 24.22.1, profile web, host 192.168.31.246, port 3080),
   capture stdout/stderr в `cutover/logs/`.
6. **Verify (в cutover-скрипте):** target server поднялся; у него target checkout в listener chain; profile hashes ==
   validated staged profile; no `skipping profile bundle`; Verify зафиксировал MyWork JSON refusal (401) vs generic control; 200-envelope доказан отдельным P-24 probe; state
   dirs no-loss. Полная HTTP-матрица (SSE, trust fences, body limits, decisions/attention) — отдельный probe P-24, не
   заявляется этой строкой.
7. **Auto-rollback при любом провале:** reverse moves + launcher restore + start old server; state = исходное.
8. После успешного Verify: зафиксировать `cutover:true` в registry, immutable evidence copy, уведомить
   (git-коммит evidence не обязателен для switch; REPORT уже на диске).

**Команда switch (одна, после P-22 и маркера):**
`pwsh -NoProfile -ExecutionPolicy Bypass -File <cutover-dir>\cutover.ps1 -Phase Switch -OwnerApproved -StagedProfile C:\DSH-Backups\migration-20261119-rc5\home\profiles\web -AcceptResidualEntryPoints`
(точная финальная форма/аргументы — по итогам P-21 drill, фиксируются в §6).

**Механизм detached-запуска:** Task Scheduler (`schtasks /create … /run`) — процесс не является потомком GUI,
поэтому переживает остановку GUI-сервера и сессии; worker пишет PID/лог/registry в cutover-dir. Fallback:
`Start-Process -WindowStyle Hidden` (проверено в P-21 drill).

## 4. Rollback (одна команда + manual recovery)

- **Команда rollback:** `pwsh -NoProfile -ExecutionPolicy Bypass -File <cutover-dir>\cutover.ps1 -Phase Rollback -OwnerApproved`
  (или `-Phase Recover -OwnerApproved -CutoverDir <dir>` если worker умер в неопределённой фазе).
- **Что восстанавливается:** live `profiles\web` из quarantine (hash-verify), launcher `dsh.cmd`/`dsh-web.cmd` из
  backup, старый сервер стартует как раньше; state-каталоги не заменялись (только копии), данные не удаляются.
- **Manual recovery:** `cutover/reports/manual-recovery.md` + точные пути quarantine; если auto-rollback FAILED —
  не начинать новых операций, восстановить старый launcher/профиль вручную по README, сохранить все логи.
- **Проверка rollback:** hash-equality профиля/лаунчера, listener отвечает старым runtime, zero staged ops/claims/
  stale leases; live-хеши до/после совпадают. Дрилл: P-21 (§6).

## 5. Node-политика и окружение

- Приёмка DSH/MyWork — **pinned Node 24.22.1** (D-06). Launcher-обёртка запускает target CLI именно им
  (`C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe`).
- Системный Node 26.13.0 остаётся для других задач машины, но не для launcher'а MyWork (check-runtime политика).
- Live профиль/данные не покидают машину; staging-каталог и backup — локальные; секретов в отчётах нет.

## 6. Результаты P-20/P-21 (заполнено до switch)

- **P-20 (bounded fake-model rehearsal): `completed`/PASS-class.** Fake `llm-replay` (zero provider I/O, no credentials),
  route `opencode-go/deepseek-v4.1-flash/max`, production path `AttemptRunPort→DshAgentRuntime`: outcome completed,
  requests 2/6, usage 28 tokens, metered estimate 11 874 (+8k margin < 100k), wall <180 s, stopReason null, tool `pwsh`
  реально исполнен, sentinel `CANARY-SENTINEL.txt` создан, graceful exit 0. Proved: orchestration/sizing/tool/budget/
  charge; NOT proved: provider behavior, SQLite checkpoint/scheduler path, usefulness/latency. Rehearsal поймал
  реальный cutover-блокер **F-20-1** (raw `ctx.sessions` без inject на Cordis 4.1.0) — исправлен `6147585`, tarballs
  перепакованы (repack3). Evidence: `p20-canary.md`, `p13-preflight.md` §9.
- **P-21 (rollback drill): `PASS`**, drill id `P21-DRILL-20261120-033652`. На repack3: **Switch PASS** (stop→target
  verified 19.1 s; profile install 17.4 s), **Verify PASS** (target checkout в listener chain, boot без silent-skip,
  MyWork route = MyWork JSON vs control, profile hashes == marker, state dirs no-loss), **Rollback PASS 11 s**
  (quarantine rename, launcher byte-for-byte restored, old server 3091, old baseline 401/401, hashDrift=[]),
  **Recover PASS 10.5 s** (worker-died-mid-swap, OQ-15/16 parity), failure injections: wrong HEAD (exit 1, listener
  unchanged), corrupt marker (exit 1 **до stop**), boot-breaking corrupt bundle → Verify fail → **auto-rollback PASS 40.6 s**;
  hash-equality 12/12 critical files, zero staged ops/claims/leases (15 таблиц = 0), live (PID 6796) и staging не тронуты.
  Найдены и исправлены drill'ом D-1…D-6 в финальном скрипте. Evidence: `p21-rollback-drill.md`,
  `cutover/P21-DRILL-RESULTS.json`, `cutover/cutover.ps1` (SHA `496f23c4…`).
- **Validation marker:** `cutover-validation.json` v1 в accepted staging profile (+ копия в `cutover/`), SHA256
  `28AE8D7C5027DECE4983F29910CD6C27A49FC9F7023CBC1FDDEF89793B898C15`; frozen consumer `-Phase Status` →
  `ready=True, errors=[]`. Содержит repack3 tarball SHA, manifest hashes, boot stderr hash, no-skip proof, P-19
  (repack3/probe4 PASS), P-21 drill id/verdict, HEAD target, `repoHead=c07ed24`.
- **P-22 freeze:** pre-freeze snapshot 1 919 файлов/689 MB + SHA256-манифест + restore-check `controller.sqlite`
  PASS; live baseline hashes; staging server остановлен identity-check (LAN 3080 снят); live не тронут; окно
  простоя ≤120 s (switch 19–27 s, rollback worst ~41 s). Evidence: `p22-freeze.md`, `POST-SWITCH-OWNER-NOTES.md`.

## 7. Preconditions checklist (все обязательны ДО switch)

| # | Условие | Статус |
|---|---|---|
| 1 | P-19 staging acceptance `READY_FOR_REVIEW` (probe PASS, 0 failures) | ☑ (`0652910`) |
| 2 | P-20 bounded rehearsal записан (proved/NOT proved честно) | ☑ completed (F-20-1 fix) |
| 3 | P-21 rollback drill PASS (auto-rollback + Recover, hash equality) | ☑ PASS `P21-DRILL-20261120-033652` |
| 4 | P-22 snapshot + restore-check + critical hashes + downtime window | ☑ (pre-freeze + worker snapshot; `p22-freeze.md`) |
| 5 | Полный REPORT на диске ДО switch (этот файл, финализирован) | ☑ `REPORT.md` + этот файл + owner notes |
| 6 | Rollback-данные проверены (quarantine-процедура, backup restore-check) | ☑ drill rollback/Recover PASS + restore-check |
| 7 | Marker `cutover-validation.json` v1 валиден | ☑ Status ready/errors=[] (SHA `28AE8D7C…`) |
| 8 | Zero version-exemptions MyWork | ☑ live/staging scan 0 |
| 9 | Owner-полномочие записано (delegation 2026-11-19) | ☑ §header |
| 10 | Старый live launcher/профиль сохранены (backup+quarantine пути готовы) | ☑ baseline hashes + worker quarantine |
| 11 | Staging server остановлен до switch (порт 3080 свободен) | ☑ identity-check stop, LAN-листенер снят |
| 12 | Никаких секретов в evidence/логах (token redacted) | ☑ P-19 скан 0 |

**Stop-условия:** неверный SHA/невалидный marker; расхождение live-хешей; отсутствие rollback-данных; превышение
окна простоя; любые секреты в логах; невозможность отката — **switch не запускается / auto-rollback**, статус
`BLOCKED` с причиной.

## 8. Post-cutover acceptance (P-24, после switch)

Полный check на pinned Node (exit 0, 0 fail/skip), HTTP-матрица exact-маршрутов (MyWork JSON), SSE, no skipped
bundles, board/session routes, фактический Node launcher'а, fake-model task smoke, наблюдение; при провале —
rollback. M3 считается достигнутым только после P-24.

## 9. Границы

- Не доказано: браузерная/визуальная приёмка GUI (headless-сессия), p95/latency, production-полезность, будущие
  0.2.x, полная Stage 5. Cutover не закрывает Stage 5.
- Staging acceptance — HTTP/композиционный уровень; визуальная часть — owner-visible после cutover.
- Однонаправленность: rollback ограничен моментом появления сессий с payload v3/team ownerName.

## 10. Evidence index

- `cutover/pre-freeze-evidence/live-baseline.txt` (live hashes/listeners/sizes/disk).
- `cutover/PRE-CUTOVER-REPORT.md` (этот файл), `cutover/reports/` (prepare/verify/rollback логи worker'а после switch).
- `p19-staging/ACCEPTANCE.md` + `probe4.json` (repack3); `p17-execution.md`; `p18-repack.md`; `p20-canary.md`; `p21-rollback-drill.md`;
  `p17-f172-subagents.md`; `p17-staging-decisions.md`; `verification/m1-review.md`, `m1-delta-review.md`; `m0-summary.md`.
- Registry: staging `migration-registry.json` (cutover:false → true после Verify).

## 11. M3 — cutover результат (append-only, 2026-11-20 03:55 +05)

**SWITCH PASS.** Detached worker (Task Scheduler → `cutover.ps1 -Phase Switch`) выполнил: precondition PASS →
registry до switch → identity-verified stop GUI PID 6796 (chain до explorer) → quarantine live profile
(`cutover-20261120-035313\quarantine\profiles\web.pre-cutover-20261120-035452`, старый package.json `28B78302…`) →
install validated staged profile (repack3, marker `28AE8D7C…`, hash-verified) → launcher swap (`dsh.cmd` cutover-шим,
`start-target.cmd`, pinned Node) → start target 0.2.2 → Verify PASS (`P23-verify-report.json`).
**Downtime 22.4 s**, registry `cutover:true`. Новый live: `http://192.168.31.246:3080`, PID 27264, pinned Node
24.22.1, target checkout `dsh-0.2.2-rc.5`; live profile hashes == marker; 0 skipped bundles. Post-cutover live probe:
**PASS 16 checks (15 PASS + 1 INFO), 0 mandatory failures**; полный гейт P-24 — `p24-post-cutover.md`/`p24-gate.log`. R-1 residuals записаны
(8 элементов). Откат доступен: `-Phase Rollback -OwnerApproved` (quarantine+backup сохранены, retention до P-24+7 дней).
Копии артефактов: `P23-switch-result.json`, `P23-verify-report.json`, `P23-registry.json`, `P23-switch.log`,
`P23-server.err.log`, `P24-live-probe.json`.
