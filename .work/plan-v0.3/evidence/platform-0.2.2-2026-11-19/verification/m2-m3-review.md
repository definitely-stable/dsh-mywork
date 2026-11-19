# V-M2/M3 — независимая верификация

- **Роль:** независимый read-only ревьюер (автор evidence не участвовал). **Дата:** 2026-11-20, 03:58–04:33 +05.
- **Объект:** M2 (P-17…P-22 evidence) и M3 (cutover-ран `C:\DSH-Backups\cutover-20261119-rc5\cutover-20261120-035313\`,
  `p24-post-cutover.md` §1–2, live-состояние, P-24 gate `p24-gate.log`).
- **Скоуп:** M2/M3. M4-изменения (P-25/P-26/P-27/P-28/P-33/ADR) исключены из оценки по указанию Lead; их влияние
  отмечено только там, где оно загрязняет M3-evidence (P-24 gate).
- **Секреты:** token из `logs/server.out.log` использован только в памяти, не печатался; cookie не логировался.

## 1. Вердикт

**PASS WITH FINDINGS** — M2-доказательства и M3-cutover воспроизводятся (live на 0.2.2-rc.5 под pinned Node 24.22.1,
профиль=marker, quarantine/rollback/дрилл, staging-паритет, HTTP-приёмка); **но P-24 canonical gate красный:
GATE_EXIT=1, 2727 tests/2719 pass/8 fail, `p24-gate.log` §3 p24 не заполнен** → статус P-24 `READY_FOR_REVIEW`
не подтверждён до зелёного перезапуска на зафиксированном HEAD. Причина красного прогона — M4-коммиты, пришедшие
во время гейта (вне scope M2/M3); на сам cutover не влияет, откат не требуется.

## 2. Проверенные команды

| # | Команда / запрос | exit | Наблюдение |
|---|---|---|---|
| 1 | `Get-NetTCPConnection -LocalPort 3080`; `netstat -ano` | 0 | listen **192.168.31.246:3080 PID 27264**; `127.0.0.1:3080` — отказ; других DSH-листенеров нет |
| 2 | `Get-CimInstance Win32_Process -Filter "ProcessId=27264"` | 0 | cmdline: pinned `…codex-runtimes\…\node.exe --import tsx/esm C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5\apps\cli\src\bin.ts web`; parent `cmd /c dsh.cmd web`; pinned node `--version` = **v24.22.1** |
| 3 | `Get-FileHash` live профиля: package.json/cordis.yml/cordis.patch.yml/pnpm-lock.yaml | 0 | `278857DE…/C300DCF2…/FAA3F6CF…/937CEE96…` — **совпадают с marker** |
| 4 | `Get-FileHash cutover-validation.json` (evidence + live) | 0 | **28AE8D7C5027DECE…** идентичен в обоих |
| 5 | Чтение live `package.json` | 0 | **12 bundles**; `@dsh-mywork/controller|web = file:C:/DSH-Backups/…/mywork-pack/dsh-mywork-*-0.2.0.tgz`; marker на месте |
| 6 | `Select-String server.err.log 'skipping profile bundle'` | 0 | **0 совпадений**; только известная transient-строка `dsh-mywork: host preflight REFUSED (…sessionController,connection)` (P-17: superseded финальным report) |
| 7 | `Get-FileHash` bin: dsh.cmd / start-target.cmd / pnpm.cmd | 0 | `FC088E3F…` (cutover-шим) / `E8372129…` / `01AAFE68…`; start-target = pinned node + HEAD-guard `9c2670d3…`, mode=source |
| 8 | `tar -xzf` repack3 tarballs + хеши | 0 | packed controller `lib/index.js 6A5B6565…`, web `client.js D42AB1FC…` = установленные в live (и в registry) |
| 9 | `Get-FileHash` quarantine (package.json/pnpm-lock/cordis.patch) + backup launcher | 0 | `28B78302…/6D2F75A5…/10EC336D…`; node_modules (46 верх. записей) и pnpm-lock на месте; backup `dsh.cmd DFBDA4D5…` = записан в registry/live-baseline |
| 10 | Чтение `cutover/P21-DRILL-RESULTS.json` | 0 | hashEquality **12/12**, drift `[]`; zeroOps — **0 по всем 15 таблицам**; live/staging untouched; marker `28AE8D7C…`; repack3 SHA |
| 11 | Чтение registry cutover-рана и staging | 0 | cutover-ран `cutover:true`, switch **PASS 03:55:13**, downtime **22.4 s**, verify **PASS**; staging registry `cutover:false` |
| 12 | `Get-CimInstance PID 11392` + listener scan | 0 | staging PID **не запущен**, LAN:3080 занят только live; факт документирован `p22-freeze.md:17` |
| 13 | Свой HTTP-пробник (pwsh + HttpClient, только GET/HEAD): token-exchange, snapshot, control, `/`, no-auth, foreign Host/Origin, HEAD | 0 | exchange **303** + `dsh-auth` cookie; snapshot **200** `{"ok":true,"value":{…,`panelState:"unavailable"`,zones:[]}}`; control **404** text/plain `not found` (≠ envelope); no-auth snapshot **401** `{"ok":false,"error":{"code":"unauthorized"}}`; `/` **200 text/html 43 054 B**; foreign Host/Origin **403** MyWork JSON; HEAD snapshot 200 |
| 14 | Чтение `p19-staging/probe4.json` | 0 | verdict **PASS**, 16 checks (15 PASS + 1 INFO), **mandatoryFailures 0** |
| 15 | Чтение `p20-result.json` | 0 | outcome **completed**, requests **2/6**, usage **28** tokens `[14,14]`, meteredRoute `opencode-go/deepseek-v4.1-flash/max`, tokenMeter estimate `11 874` (`known`), `stopReason=null`, tool `pwsh`, sentinel `DSH-022-RC5-FAKE-MODEL` |
| 16 | `mywork-pack\SHA256SUMS.txt` + `p18-pack-manifest.json` | 0 | `2C5E7A11…`/`9E3729C1…`, `sourceHead=6147585` — совпадает с маркером/установленным |
| 17 | Чтение `p24-gate.log` (финал) | — | **GATE_EXIT=1**, `GATE_DURATION_S=1379.5`, head start `224847c`; `ℹ tests 2727 / pass 2719 / fail 8 / skip 0 / todo 0`; пройдены runtime/typecheck/build/smoke/tests, **plan/ledgers не выполнялись** |
| 18 | `node --test --test-isolation=none tests/runtime.test.mjs tests/ui-attributes.test.mjs tests/web-fail-state.test.mjs` | 1 | 33/31/2: `runtime.test.mjs:741` (ports `[]` ≠ `[['dsh-session','session/v1']]`) и `ui-attributes.test.mjs:136` воспроизводятся на HEAD `2beed43`; 6 web-fail-state в гейте были транзиентны (сейчас проходят). Позже `ae3ecc1` починил ui-тест, runtime-тест всё ещё правится (`M`) — это M4, вне scope |
| 19 | Скан секретов по evidence (`token=[A-Za-z0-9_-]{20,}`, `?token=…`, `dsh-auth-…`, `Set-Cookie`, `authorization:`) | 0 | **0 реальных токенов**; единственное совпадение — текст `token=present (redacted)` в `probe3.log:1` |
| 20 | `git status/log` (read-only) + mtime исходников | 0 | gate стартовал на `224847c`; во время прогона появились коммиты `2e88211` (04:08:37), `2beed43` (04:11:14), `0869ffb` (04:11:15) и правки `packages/controller/src/*.ts` (04:04–04:05) |
| 21 | Скан version-exemptions: staging/cutover registry, live profile, `.dsh-market/state.json` | 0 | **0 exemptions**; `disabled: []` |
| 22 | Чтение `REPORT.md`, статусов evidence | 0 | Stage 5 **не заявлен закрытым** (строки 5–6, 100); статусы `READY_FOR_REVIEW`/`BLOCKED`; «REPORT — не приёмка» (§9) |

## 3. Findings

### MAJOR

**F1. P-24 canonical gate красный; P-24 `READY_FOR_REVIEW` не обоснован.**
`p24-gate.log:3185-3191` (`tests 2727 / pass 2719 / fail 8`), `:3194-3400` (список 8 падений), `:3451-3453`
(`[ELIFECYCLE] Command failed with exit code 1.`, `GATE_EXIT=1`, `GATE_DURATION_S=1379.5`); `p24-post-cutover.md:38-42`
§3 — плейсхолдер «заполняется после завершения». Падения: `tests/runtime.test.mjs:725` (порты `[]` вместо
`[['dsh-session','session/v1']]`), `tests/ui-attributes.test.mjs:136` (новые `data-mw-apply`/`data-mw-connection` не в
allowlist), 6× `tests/web-fail-state.test.mjs` (`2 !== 1`). Причина — M4-коммиты, пришедшие **во время** гейта;
`runtime`-падение воспроизводится и после гейта (тест ещё правится). **Влияние:** P-24 нельзя принимать по этому
лог-у; на cutover/rollback не влияет. **Минимальный фикс:** закрыть M4-регрессии, перезапустить gate на
зафиксированном HEAD, заполнить §3 (GATE_EXIT/totals/step verdicts) только после зелёного прогона.

**F2. Гейт шёл по движущемуся дереву — результат не атрибутируется ревизии.**
`p24-gate.log:1` фиксирует HEAD только на старте (`224847c`); во время прогона (03:56:49→04:19:48) появились
коммиты `2e88211`, `2beed43`, `0869ffb` и правки исходников (mtime 04:04:53/04:05:23) — тесты шли с 04:01:50.
В логе нет `git status --porcelain`/source-fingerprint, поэтому 6 транзиентных падений web-fail-state недоказуемо
относятся к ревизии. **Минимальный фикс:** precondition «clean tree» + запись HEAD/status/fingerprint на старте и
финише (как в M1/t09 практике).

### MINOR

**F3. `cutover/PRE-CUTOVER-REPORT.md` §1 содержит устаревшие staging-факты.**
`:22` `PID 19304` (фактический accept/drill PID — **11392**, `p21-rollback-drill.md:17`, `p22-freeze.md:17`);
`:23` `pnpm-lock 250B0C93…` (факт/marker — **937CEE96…**); `:25` ссылка на `probe3.json`/16/16, тогда как для cutover
принят **probe4 на repack3** (`ACCEPTANCE.md:82-94`). **Фикс:** обновить §1 (и evidence-index §10) значениями
маркера/repack3.

**F4. Staging registry хранит устаревшие значения.** `C:\DSH-Backups\migration-20261119-rc5\migration-registry.json:141`
`execution.stagingProfileHashesAfterInstall.pnpm-lock.yaml = 250B0C93…` (факт 937CEE96…); `:220-222` `pending` перечисляет
уже выполненные P-19 re-probe/P-21/P-22-23. **Фикс:** пометить registry как staging-frozen и/или обновить execution-блок
после M3 (cutover-ран — источник истины).

**F5. `cutover/SHA256SUMS.txt` рассинхронизирован и неполон.** `:8` PRE-CUTOVER-REPORT.md = `6cc106da…`/14 628 B,
факт `d34c5d90…`/18 264 B (дополнен 03:49/04:00, коммит `0629aae`); нет строк для `P23-*`, `P24-live-probe.json`,
`p24-post-cutover.md`. **Фикс:** перегенерировать манифест после P-24 и включить post-switch evidence.

**F6. Путь cutover-рана в owner/recovery-документах неверен.** `cutover/POST-SWITCH-OWNER-NOTES.md:33,35,41`,
`p24-post-cutover.md:20`, `p22-freeze.md:42,61` указывают `…\cutover-20261119-rc5\runs\<timestamp>` / `runs\cutover-…`,
тогда как реальный ран — верхнеуровневый `C:\DSH-Backups\cutover-20261119-rc5\cutover-20261120-035313`
(switch.log/verify-report/task-switch.log); `runs\real-20261120` — неудавшаяся pre-freeze попытка (внутри только
`task.log`; `-Phase Recover` по нему откажется «not prepared», что видно в том же `task.log`). **Фикс:** исправить пути
(в p24 §5 путь уже верный — привести §1 к нему).

### NIT

**F7.** «16/16 PASS» (`p24-post-cutover.md:28-30`, `REPORT.md:84`) — фактически 15 PASS + 1 INFO (control-дискриминатор),
корректно «16 checks, 0 mandatory failures» (`probe4.json`).
**F8.** `p24-post-cutover.md:20` опечатка «guad» → «guard»; claim об остановке staging (`p22-freeze.md:17`) без
stop-лога/exit-code (сам факт подтверждён мной: PID 11392 нет, порт свободен).
**F9.** `PRE-CUTOVER-REPORT.md` §3/§6 обещает в switch-Verify проверки «both rows active / hostPreflight.refused=false /
SSE», которых в `P23-verify-report.json` нет (там skip-маркеры, 401-отказ, profile hashes, state dirs); 200-envelope/SSE
доказаны позже P-24 probe. **Фикс:** выровнять формулировки §3/§6 или расширить Verify.

## 4. Что подтверждено

1. **Live-идентичность:** listener `192.168.31.246:3080` PID 27264; pinned Node **24.22.1**; cmdline — target checkout
   `apps/cli/src/bin.ts web`; launcher `dsh.cmd` (`FC088E3F…`)=cutover-шим → `start-target.cmd` (`E8372129…`, HEAD-guard
   `9c2670d3…`); `127.0.0.1:3080` не отвечает (как заявлено).
2. **Профиль:** 12 bundles (= staging registry = cutover registry); MyWork 0.2.0 repack3 tarballs (`2C5E7A11…`/`9E3729C1…`),
   установленные артефакты байт-в-байт = packed (`6A5B6565…`/`D42AB1FC…`); marker `28AE8D7C…` присутствует и идентичен
   evidence-копии; 4 manifest-хеша = marker; `skipping profile bundle` в stderr — **0**.
3. **Quarantine/rollback:** старый профиль сохранён целиком (`package.json 28B78302…`, lock `6D2F75A5…`, patch
   `10EC336D…`, node_modules, patches); backup launcher `DFBDA4D5…` записан; rollback-команда документирована
   (registry `entryPoints.rollbackCommand`, `MANUAL-RECOVERY.md`, owner-notes). P-21 drill: switch+verify+rollback+Recover+
   auto-rollback+refusals PASS, hash-equality **12/12** (drift `[]`), zero ops (15 таблиц = 0), live/staging не тронуты.
4. **Staging vs live:** staging home и live установленный профиль совпадают по 4 манифестам (+ marker); staging-сервер
   не слушает (PID 11392 отсутствует); registry `cutover=true` только в cutover-ране; `P23-*` repo-копии байт-в-байт
   равны файлам рана (switch.log, switch-result, verify-report, registry).
5. **HTTP-приёмка (мой независимый прогон):** 303 token-exchange → `dsh-auth` cookie; snapshot **200 MyWork envelope**
   (`panelState:"unavailable"`, `zones:[]`); control 404 generic; no-auth snapshot **401 MyWork JSON**; `GET /` 200 HTML
   43 054 B; HEAD 200; foreign Host/Origin 403 MyWork JSON. `P-24-live-probe.json` (PASS, 0 mandatory failures) согласуется.
6. **M2-числа:** `probe4` PASS/0 failures/16 checks; P-20 completed (2/6 requests, 28 tokens, metered 11 874, tool+sentinel,
   `stopReason=null` как задокументировано); P-21 12/12+zero ops; marker repack3; 0 version-exemptions; tarballs=маркер.
7. **Границы честные:** `panelState:"unavailable"` (нет taskgraph-адаптера) заявлен в P-24/ACCEPTANCE/PRE-CUTOVER;
   браузер/визуал не заявлен; R-1 residuals (8) в registry; REPORT не закрывает Stage 5; статусы `READY_FOR_REVIEW`/`BLOCKED`.
8. **Гигиена:** 0 реальных токенов в evidence; `.credentials.yaml` только SHA256 (hashOnly); raw token — только в
   backup-логе вне repo; `P23-server.out.redacted.log` redacted.

## 5. Что осталось непроверенным / границы

1. **P-24 canonical gate не подтверждён** (F1/F2): красный прогон, plan/ledgers не выполнялись, результат не
   атрибутируется ревизии; нужен перезапуск на зафиксированном HEAD. M4-регрессии (вне scope) — исправляются
   параллельно (`ae3ecc1` уже починил ui-тест; `tests/runtime.test.mjs` правится на момент ревью).
2. **Браузер/визуал GUI** не проверялись (нет браузерной сессии): только HTTP/HTML/контракты; рендер/слоты/локаль — owner.
3. **SSE и oversized POST 413** не перепроверял сам: POST — вне моего read-only ограничения; SSE взят из P-24 probe
   (маршрут `/api/mywork/v1/events` заявлен там и в owner-notes; я проверил только GET snapshot/HEAD).
4. **Fake-model task smoke на live** не перезапускался (нужен второй host-инстанс; P-20 — изолированный p20-home).
5. **P-21 drill raw artifacts** (`p21-drill\`) не перечитывал полностью: опирался на `P21-DRILL-RESULTS.json`,
   `p21-rollback-drill.md` и summaries switch/rollback JSON.
6. **Акт остановки staging** отдельного лога не имеет (см. F8); проверено только результирующее состояние.
7. **p24-post-cutover.md §3** на момент ревью (mtime 03:59:39) не заполнен; gate завершился уже после.
8. **R-1 residual:** старые команды/ярлыки по-прежнему способны поднять старый runtime (accepted residual; ownerAction
   записан); проверял только констатацию, не запускал старую команду.

## 6. Секреты / гигиена

- Токен читался из `C:\DSH-Backups\…\logs\server.out.log` и использовался только в памяти; в отчёте/логах ревью его нет,
  cookie не печатался; все мои HTTP-запросы — GET/HEAD.
- Скан evidence: `token=[A-Za-z0-9_-]{20,}` / `?token=` / `dsh-auth-…` / `Set-Cookie` / `authorization:` → **0** реальных
  секретов; единственное совпадение — литерал `token=present (redacted)`.
- `reports/critical-hashes.before.json` хранит `.credentials.yaml` только SHA256 (hashOnly); содержимое не копировалось.
- Version-exemptions: **0** (staging registry:87, cutover registry:324, live profile scan, `.dsh-market/state.json`).
- Статусы: `READY_FOR_REVIEW` (P-17/P-18/P-19/P-20/P-21/P-22/P-24), `BLOCKED` — как stop-условие; REPORT §9 прямо
  говорит «evidence, не приёмка»; Stage 5 не закрыт (REPORT:5-6,100).
