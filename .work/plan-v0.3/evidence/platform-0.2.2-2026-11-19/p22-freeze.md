# P-22 — pre-cutover freeze (snapshot, restore-check, REPORT on disk, launch record)

- **Срез:** E2/M3 gate, plan task P-22; board `task-31`. **Исполнитель/решение:** Lead.
- **Дата:** 2026-11-20 02:30–03:45 +05. **Статус:** `READY_FOR_REVIEW` (switch — отдельная фаза P-23).
- **Модель:** LIVE НЕ останавливался до самого switch; coherent backup/quarantine выполняет сам switch-worker
  (после identity-verified stop), поэтому pre-freeze пакет + restore-check сделаны заранее, а реальный snapshot
  пишется worker'ом в cutover-ран. Это соответствует L-04: REPORT/evidence — на диске **до** switch.

## 1. Pre-freeze пакет

| Что | Значение | Где |
|---|---|---|
| Pre-freeze snapshot live-данных | 1 919 файлов / 688 979 154 B (sessions, storages, dsh-mywork, task-board, bin) | `C:\DSH-Backups\cutover-20261119-rc5\pre-freeze-snapshot\` + `SHA256-MANIFEST.txt` |
| Restore-check | `controller.sqlite` копия → SHA256 equal = **True** | выполнен 2026-11-20 |
| Live baseline hashes | `dsh.cmd DFBDA4D5…`, `dsh-web.cmd AE8247A9…`, `dsh-guard.mjs C20A213B…`; profile `package.json 28B78302…`, `cordis.yml C300DCF2…`, `cordis.patch.yml 10EC336D…`, `pnpm-lock 6D2F75A5…`, `pnpm-workspace 8B9122A8…` | `cutover/pre-freeze-evidence/live-baseline.txt` |
| Live listener/процесс | PID 6796, `0.0.0.0:3080`, `node --import tsx/esm apps/cli/src/bin.ts "web"` | там же |
| Staging (accepted, repack3) | profile `278857DE/FAA3F6CF/C300DCF2/937CEE96`; staging server PID 11392 остановлен identity-check (LAN-листенер 3080 снят) | `live-baseline.txt`, `p19-boot.pid` |
| Validation marker | `cutover-validation.json` v1 SHA256 **28AE8D7C…** (repack3 tarballs `2C5E7A11…`/`9E3729C1…`; P-19 repack3 PASS; P-21 drill id `P21-DRILL-20261120-033652` PASS) | accepted staging profile + `cutover/` |
| `-Phase Status` (read-only) | exit 0; marker validation `ready`, `errors: []`; live untouched; port 3080 свободен от staging | этот файл |
| Окно простоя | **≤120 s** ориентир: switch 19–27 s (drill), auto-rollback worst ~41 s; boot target в пределах verify-окна | P-21 |
| Retention/ACL | quarantine+backup до P-24 + ≥7 дней, не автоудалять; ACL owner-only от `C:\DSH-Backups` | README v3/OQ-20 |

## 2. Preconditions checklist (все зелёные на момент запуска)

| # | Условие | Статус |
|---|---|---|
| 1 | P-19 staging acceptance READY_FOR_REVIEW (probe4 repack3 PASS, 0 failures) | ☑ `0652910`/`c07ed24` + `p19-staging/ACCEPTANCE.md` §5 |
| 2 | P-20 rehearsal completed (fake-model, budget/stopReason, F-20-1 fix) | ☑ `p20-canary.md`, commit `c07ed24` |
| 3 | P-21 drill PASS (switch+verify+rollback+auto-rollback+refusals; hash equality 12/12; zero ops; live untouched) | ☑ `P21-DRILL-RESULTS.json`, marker |
| 4 | Final REPORT/evidence на диске ДО switch | ☑ `REPORT.md`, `PRE-CUTOVER-REPORT.md`, этот файл, `POST-SWITCH-OWNER-NOTES.md` |
| 5 | Rollback-данные проверены (drill rollback PASS 11 s; Recover PASS 10.5 s; quarantine/backup) | ☑ P-21 |
| 6 | Marker v1 валиден frozen-consumer'ом | ☑ Status ready |
| 7 | Zero version-exemptions MyWork | ☑ scan 0 |
| 8 | Owner-полномочие (delegation 2026-11-19; L-04 процедура) | ☑ DECISIONS.md §header/§L-04 |
| 9 | Staging остановлен, порт 3080 свободен, live не тронут | ☑ §1 |
| 10 | Секретов в evidence нет (token redacted) | ☑ P-19/P-20 scan 0 |

## 3. Switch launch record (записывается непосредственно перед запуском)

- Механизм: **Task Scheduler** (процесс не является потомком GUI-сервера и переживает его остановку; L-04)
  через launcher `C:\DSH-Backups\cutover-20261119-rc5\launch-switch.cmd`, task `DSH-Cutover-20261120`.
- Точная команда: `cutover.ps1 -Phase Switch -OwnerApproved -StagedProfile C:\DSH-Backups\migration-20261119-rc5\home\profiles\web -AcceptResidualEntryPoints -CutoverDir C:\DSH-Backups\cutover-20261119-rc5\cutover-20261120-035313`
- Запуск: `schtasks /Run /TN "DSH-Cutover-20261120"`; момент запуска и PID задачи фиксируются в этом файле
  append-строкой при вызове (если сессия переживёт — допишет Lead; иначе worker-лог в cutover-ране).
- **Ожидаемое поведение:** worker останавливает live GUI (PID 6796) → coherent backup → quarantine профиля →
  install validated staged profile → launcher swap → start 0.2.2 → Verify (MyWork JSON exact routes, no skipped,
  runtime.registered) → `cutover:true`; при провале — auto-rollback и BLOCKED-запись.
- После switch: новые инструкции — `POST-SWITCH-OWNER-NOTES.md`; P-24 — после resume.

## 4. Границы

- Pre-freeze snapshot — не coherent (live работал); coherent snapshot пишет switch-worker после stop (в его ран).
- Браузерная/визуальная приёмка не автоматизирована (P-24/owner).
- Приёмка — за владельцем: статус остается `READY_FOR_REVIEW`, switch выполняется по делегированной M3-процедуре.

## 5. Launch record (append-only, заполняется перед запуском)

- **2026-11-20 ~03:52 +05** — switch запускается через Task Scheduler (механизм проверен self-test: task создан/выполнен/
  Last Result=0). Launcher: `C:\DSH-Backups\cutover-20261119-rc5\launch-switch.cmd`; task `DSH-Cutover-20261120`;
  команда: `cutover.ps1 -Phase Switch -OwnerApproved -StagedProfile C:\DSH-Backups\migration-20261119-rc5\home\profiles\web
  -ProbeHost 192.168.31.246 -AcceptResidualEntryPoints -CutoverDir C:\DSH-Backups\cutover-20261119-rc5\cutover-20261120-035313`.
- Preconditions на момент запуска: marker v1 valid (28AE8D7C…), P-21 drill PASS, P-19 repack3/P-20 PASS, staging
  остановлен, live baseline не изменён (dsh.cmd DFBDA4D5…, listener PID 6796), REPORT/PRE-CUTOVER/owner notes на диске.
- Ожидаемый downtime ≤120 s; при провале — auto-rollback и BLOCKED-запись в cutover-ране.

- **2026-11-20 ~03:52 +05** — первая попытка через Task Scheduler завершилась exit 1 **до любых изменений live**:
  `cutover directory not found: ...\runs\real-20261120` — каталог рана должен существовать заранее (dry-run
  подтвердил; live PID 6796/launcher не изменены). Исправлено: каталог создан, launcher пишет `task.log` и
  `TASK_EXIT`; добавлен независимый post-check task (пишет listener/registry/marker через 3 мин).
