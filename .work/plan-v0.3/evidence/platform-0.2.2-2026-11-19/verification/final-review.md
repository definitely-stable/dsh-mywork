# FINAL REVIEW — кампания 29

- **Роль:** независимый финальный read-only ревьюер (автор evidence не участвовал; правок в репозиторий/профиль/registry не вносил).
- **Дата:** 2026-11-20, 04:52–05:10 +05. **Объект:** итоговое состояние кампании 29 (M0–M4 + cutover), HEAD `7865b12` (ветка `stage5/board-surface`).
- **Метод:** только чтение файлов, `git log/status/diff/show`, `Get-FileHash`, `Get-NetTCPConnection`/`netstat`, `Get-CimInstance`, HTTP **GET/HEAD** на live. Токен читался из boot-лога cutover-рана только в память и не печатался (длина 43); cookie/Set-Cookie не выводились.
- **Секреты:** в evidence и в этом отчёте токенов нет (скан §7).
- **Ограничение записи:** единственные записи ревьюера — этот файл и `.tmp/final-review/` (gitignored).

## 1. Вердикт

**PASS WITH FINDINGS** — кампания 29 воспроизводится и не содержит BLOCKER/MAJOR: live GUI реально работает на DSH `0.2.2-rc.5` под pinned Node `24.22.1` с принятым staging-профилем (marker `28AE8D7C…`), P-34 дал зелёный канонический гейт `GATE_EXIT=0` (2746/2746) на неизменном коде, а честность границ (Stage 5 не закрыт, `panelState:"unavailable"`, публикация не выполнена, ADR — Proposed) подтверждена.

**Приёмку владельцу блокировать нечем** (0 BLOCKER, 0 MAJOR); **12 находок MINOR/NIT** (5 MINOR, 7 NIT) относятся к точности delta-документа и остаточным хвостам M2/M3-findings (F3/F5/F6/F7/F8 закрыты частично, F2 закрыт по существу, но не по предписанной процедуре). Все чинятся правкой документов/манифеста, без повторного гейта и без отката.

**Сводка:** 0 BLOCKER · 0 MAJOR · 5 MINOR · 7 NIT. Delta V-M2/M3: F1 FIXED, F2 PARTIAL, F3 PARTIAL, F4 FIXED, F5 PARTIAL, F6 PARTIAL, F7 OPEN, F8 PARTIAL, F9 FIXED.

## 2. Delta-верификация находок V-M2/M3 (F1…F9)

| ID | Severity | Статус | Доказательство (мой файл/команда) |
|---|---|---|---|
| **F1** | MAJOR | **FIXED** | `p34-gate.log:1` (`head=0d2faa8`); `:3208-3214` `tests 2746 / pass 2746 / fail 0 / cancelled 0 / skipped 0 / todo 0`; `:3271` `check-plan-citations: PASS (scope=full)`; `:3290` `ledger-sync: PASS` (56 карточек, 0 mismatches); `:3291-3292` `GATE_EXIT=0`, `GATE_DURATION_S=1182.3` (старт 04:32:01.8 + 1182.3 s = 04:51:44 = mtime файла). `p24-post-cutover.md:38-48` §3 заполнен фактическим `GATE_EXIT=1`/mixed-tree и указателем на P-34. Остаток: §6 противоречит §3 (см. MINOR-3). |
| **F2** | MAJOR | **PARTIAL** (существо закрыто, процедура — нет) | Существо проверено независимо: финальный коммит `7865b12` имеет parent `0d2faa8`; `git diff --name-only 0d2faa8..HEAD` вне `.work/` = **0 файлов**; новые mtime исходников ≤ 04:26:59 (< старта гейта 04:32:01); `git status` — 0 изменённых tracked. Т.е. гейт атрибутируется коду `0d2faa8` = коду текущего HEAD. **Но** предписанный фикс («clean-tree precondition + запись HEAD/status/fingerprint на старте и финише») в лог не внесён: есть только `head=0d2faa8` в строке старта, нет `git status --porcelain`, нет fingerprint и нет строки HEAD на финише. |
| **F3** | MINOR | **PARTIAL** | Исправлено: `cutover/PRE-CUTOVER-REPORT.md:22` PID **11392** (= `p21-rollback-drill.md:17`, `p19-staging/ACCEPTANCE.md:86`); `:23` pnpm-lock **937CEE96…** (= live/marker); `:157` evidence-index → `probe4.json (repack3)`. **Не исправлено:** `:25` по-прежнему ссылается на `probe3.json` и «16/16» (принятый cutover probe — **probe4**: `p19-staging/probe4.json` = PASS, 16 checks, 15 PASS + 1 INFO, `mandatoryFailures: []`); `:52` по-прежнему «staging server (PID **19304**)». |
| **F4** | MINOR | **FIXED** | `C:\DSH-Backups\migration-20261119-rc5\migration-registry.json:107`: «FROZEN after M3 (2026-11-20): … execution block predates … (PID 11392, pnpm-lock 937CEE96) … authoritative post-cutover record is …\cutover-20261120-035313\migration-registry.json (cutover:true)»; `:5` `"cutover": false`; `:142` старое значение 250B0C93 осталось, но помечено как историческое. |
| **F5** | MINOR | **PARTIAL** | `cutover/SHA256SUMS.txt` перегенерирован: 23 строки, включая `P23-*` (11–16) и `P24-live-probe.json` (18); мой `Get-FileHash` по манифесту: **22/23 совпадают**. **Не совпадает:** `:21 PRE-CUTOVER-REPORT.md` = `EC46DC43…`, факт `937C83D2…` (18 526 B; git-blob равна worktree, значит расхождение не CRLF-артефакт). `p24-post-cutover.md` в манифест не входит (лежит вне `cutover/`, приемлемо). |
| **F6** | MINOR | **PARTIAL** | Исправлено: `p22-freeze.md:42,61` → `…\cutover-20261119-rc5\cutover-20261120-035313`; `p24-post-cutover.md:20` → `cutover-20261120-035313\quarantine\…`; `cutover/POST-SWITCH-OWNER-NOTES.md:35,41` → реальный ран + пометка, что `runs\real-20261120` — неудавшаяся pre-freeze попытка. **Не исправлено:** `POST-SWITCH-OWNER-NOTES.md:33` всё ещё `…\cutover-20261119-rc5\runs\<timestamp>`. |
| **F7** | NIT | **OPEN** | `p24-post-cutover.md:28` исправлен → «16 checks (15 PASS + 1 INFO control), 0 mandatory failures». Остались: `REPORT.md:84` «PASS 16/16», `REPORT.md:109` «live probe 16/16 PASS», `cutover/PRE-CUTOVER-REPORT.md:170` «PASS 16/16, 0 failures». Факт (probe4): 16 checks = 15 PASS + 1 INFO, `mandatoryFailures: []`. |
| **F8** | NIT | **PARTIAL** | Опечатка исправлена: `p24-post-cutover.md:20` «guad» → «guard». **Остаток:** `p24-post-cutover.md:15` добавлено «(остановлен identity-check перед switch; **stop-лог в cutover-ране**)» — проверка показала, что в cutover-ране staging-stop лога нет: PID 11392 не встречается ни в `logs/*`, ни в `reports/*`, ни в `migration-registry.json` (единственное «staging» в `logs/switch.log` — «staging tree stays intact»); `p20fix-stop.log` (03:04:34) относится к предыдущему инстансу до accepted-boot 03:06:13. Сам факт остановки подтверждён (PID 11392 отсутствует, LAN-листенер только у live). |
| **F9** | NIT | **FIXED** | `cutover/PRE-CUTOVER-REPORT.md:59-62` §3 переписан: Verify = поднялся target, target checkout в chain, profile hashes == marker, no silent-skip, MyWork route vs control, state dirs no-loss; «Полная HTTP-матрица (SSE, trust fences, body limits, decisions/attention) — отдельный probe P-24, не заявляется этой строкой». §6 (`:102-108`) не обещает «both rows active / hostPreflight.refused=false / SSE». Nuance-NIT: §3 говорит «MyWork JSON envelope vs control», а `P23-verify-report.json` фактически зафиксировал 401 MyWork-JSON refusal vs generic (200-envelope доказан позже P-24 probe). |

## 3. Claims кампании против evidence

| # | Claim | Команда/файл | Наблюдение | Вердикт |
|---|---|---|---|---|
| 1 | **P-34 green** на frozen tree | `p34-gate.log:1,3208-3214,3271,3290-3292`; мой `git log/diff` | START 04:32:01.8 `head=0d2faa8`; 2746/2746, 0 fail/cancelled/skipped; citation PASS scope=full; ledger PASS (56/0/INDEX derivable); `GATE_EXIT=0`, 1182.3 s; после гейта — только docs/evidence (`git diff 0d2faa8..HEAD` вне `.work/` = 0); HEAD `7865b12` parent `0d2faa8` | **PASS** |
| 2 | **Live = 0.2.2-rc.5, pinned Node 24.22.1** | `netstat`/`Get-NetTCPConnection`; `Get-CimInstance 27264` | единственный листенер `192.168.31.246:3080` PID 27264; процесс — pinned `…codex-runtimes\…\node.exe --import tsx/esm C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5\apps\cli\src\bin.ts web`; parent `cmd /c "…\.dsh\bin\dsh.cmd" web`; exe pinned = v24.22.1; `127.0.0.1:3080` TCP refused | **PASS** |
| 3 | **Принятый staging-профиль + marker** | `Get-FileHash` live профиля + маркер | `package.json 278857DE…`, `cordis.yml C300DCF2…`, `cordis.patch.yml FAA3F6CF…`, `pnpm-lock 937CEE96…` = marker `cutover-validation.json` (SHA **28AE8D7C…** = evidence-копия); 12 bundles в `dsh.profile.bundles` (вкл. `@dsh-mywork/controller|web`); 0 «skipping profile bundle» во всех логах cutover-рана (prepare/server.*/switch-worker/switch.log) | **PASS** |
| 4 | **Cutover-ран: switch/verify PASS, downtime 22.4 s, registry cutover:true** | `C:\DSH-Backups\cutover-…-035313\` | `switch.verdict=PASS` (03:54:48→03:55:13), `success=true`, `verifyVerdict=PASS`, `downtimeSeconds=22.4`, verify attempt 1 `failures=[]`, `skipMarkersFound=""`, profile hashes, state dirs PASS, posture 403; registry `cutover=true`, `versionExemptions: 0`, 8 `residualOldEntryPoints`; quarantine манифесты старого live (`28B78302/6D2F75A5/10EC336D`) | **PASS** |
| 5 | **HTTP-приёмка live (MyWork envelope / control / no-auth)** | мой GET/HEAD-пробник (токен из `logs/server.out.log`, не печатался) | token-exchange **303** + 1 `dsh-auth` cookie; `GET /api/mywork/v1/board/snapshot` **200** `application/json` `ok=true`, `panelState="unavailable"`, `zones=0`; `GET /api/nonexistent` **404** `text/plain "not found"` (не envelope); snapshot без auth **401** `{"ok":false,"error":{"code":"unauthorized",…}}`; `HEAD snapshot` **200**; `HEAD /` **200**; `GET /` **200** HTML **43 054 B** | **PASS** |
| 6 | **M0: единый источник + CI-пины** | `scripts/dsh-target.mjs`; `packages/*/package.json`; `.github/workflows/ci.yml` | `TARGET_VERSION 0.2.2-rc.5`, `TARGET_COMMIT 9c2670d3…`, `SUPPORTED_RANGE ^0.2.2-rc.5`, `NODE_VERSION 24.22.1`, `CLI_PIN` exact; controller/web `version 0.2.0`, `engines.dsh ^0.2.2-rc.5`; ci.yml node `24.22.1` (3 job) + negative-control `22.19.0`, ссылки на single source; `m0-focused.log` 41/41; V-M0 PASS WITH FINDINGS, MAJOR закрыт (`p03-p04-delta-vm0.md`) | **PASS** |
| 7 | **M1: гейт 2707/2707 + D-1/F-17-1/F-20-1** | `p15-gate.log`; исходники; **мой прогон** focused | `p15-gate.log`: 2707/2707, 0 fail/skip, `GATE_EXIT=0`, 1390.6 s; код: D-1 fallback `inspect`→`observeSession` (`dsh-session.ts:97-102,246-260`; `index.ts:1542-1546,1800-1815`), F-17-1 `mountDshRuntimeWhenHostReady`/`ctx.inject` (`index.ts:1546,1606-1626`), F-20-1 inject-free `ctx.get` (`index.ts:1757+`, тест `preflight.test.mjs:431`); delta V-M1 — `FIXES VERIFIED` | **PASS** |
| 8 | **Focused-тесты (мой прогон, pinned Node 24.22.1)** | `node --test --test-isolation=none <10 файлов>` (пофайлово и вместе) | preflight **34/34**, doctor-report **12/12**, runtime **21/21**, boundaries **32/32**, ui-attributes **2/2**, web-p28-ui **3/3**, web-fail-state **10/10**, plugin-market **4/4**, plan-citations-gate **13/13**, dsh-target **4/4**; суммарно **135 tests / 135 pass / 0 fail**, exit **0** у каждого файла (лог `.tmp/final-review/per-file.txt`) | **PASS** |
| 9 | **M2-числа: P-19/P-20/P-21/P-22** | `probe4.json`; `p20-result.json`; `P21-DRILL-RESULTS.json`; pre-freeze snapshot | probe4 PASS, 16 checks (15 PASS + 1 INFO), `mandatoryFailures: []`; P-20 `completed`, requests 2/6, usage 28 `[14,14]`, metered 11 874, tool `pwsh`, sentinel, exit 0, `stopReason=null`; P-21 hashEquality **12/12** drift `[]`, zeroOps **0** по 15 таблицам, live PID 6796/staging PID 11392 untouched, marker; P-22 snapshot = **1919** payload-файлов / **688 979 154 B** (1920 с манифестом / 689 380 551 B) — совпадает | **PASS** |
| 10 | **M4: P-25/P-27, P-28, P-26, P-33, ADR, P-32** | `p25-p27.md`, `p25-tests.log`; `p28-ui-borrows.md`; `docs/plugin-market/index.json`; `01-MASTER-PLAN.md` §16; `docs/decisions/ADR-029..031` | P-25 focused **78/78** (лог) + мутации red/restore (doctor-report mutation — red SyntaxError; sessionquery-nop — red assertion); P-28 focused **165/165** (evidence table) + мои web-тесты зелёные; index.json format 1, **2** плагина, version 0.2.0, `engines.dsh ^0.2.2-rc.5`, `source: git @ 0629aae1…`, статус draft; P-33: 6 FIX-IN-P-33 + 9 HISTORICAL + 2 CLOSED-SUPERSEDED = 17 текстовых, 6 closure + **6 `trigger not observed`** (R-62/64/65/66/75/86, `p26-p33.md:41-46`); ADR-029/030/031 — `Status: Proposed (not adopted)`; REPORT.md существует | **PASS** (polarе: P-33-арифметика в REPORT — NIT) |
| 11 | **F5: манифест целостности** | `Get-FileHash` по `cutover/SHA256SUMS.txt` | 22/23 OK; `PRE-CUTOVER-REPORT.md` mismatch (`EC46DC43…` vs `937C83D2…`) | **FAIL (MINOR)** |
| 12 | **Rollback одной командой (owner)** | `cutover.ps1:69-88,1475-1495`; `Get-ChildItem C:\DSH-Backups\cutover-20261119-rc5` | `-Phase Rollback -OwnerApproved` валиден (`ValidateSet` содержит Rollback/Recover); default `CutoverDir` разрешается `Get-NewestCutoverDir` по `BackupRoot\cutover-*` — единственный `cutover-*` = реальный ран `cutover-20261120-035313`; команда записана в registry/owner-notes/MANUAL-RECOVERY; path `…\cutover\cutover.ps1` существует (SHA `496F23C4…` по манифесту) | **PASS** (не исполнялся — read-only) |

## 4. Находки

### BLOCKER / MAJOR

**Нет.** Ни одна находка не требует отката, повторного cutover или повторного гейта; owner acceptance не блокируется.

### MINOR

**M-1. `cutover/SHA256SUMS.txt:21` не верифицирует `PRE-CUTOVER-REPORT.md`.**
В манифесте `EC46DC438A192039BA0F7D74905A844BC175D12E2832ECB94B65CD1AF631AD27`, факт `937C83D254A7F90BFFBC6A851D0BD1C99F535FF31F58DBF1239DFFF37EACBCE6` (18 526 B; git-blob (`git cat-file blob HEAD:…`) равен worktree — не line-ending артефакт). Остальные 22 строки сходятся, поэтому манифест был перегенерирован до последней правки этого файла.
**Минимальный фикс:** перегенерировать `SHA256SUMS.txt` после финальной правки (или обновить строку 21), затем `sha256sum -c` = 23/23. Не блокирует приёмку (runtime-артефакты cutover в манифесте верны), но до архивации immutable-пака — поправить.

**M-2. `p24-post-cutover.md:76-82` §7: повреждённый текст + завышенный closure-claim.**
`:78` — «…закрыты:**ключается** P-34» (сломанная вставка); `:79` — «frozen HEAD \x00d2faa8»: в файле **NUL-байт** (offset 8226) вместо ведущего `0` SHA (`HEAD \0d2faa8`); это единственный NUL в evidence (скан всех `*.md/*.json/*.log/*.txt`). Плюс `:81-82` утверждает, что F3–F6/F7/F8/F9 «исправлены», тогда как F3, F5, F6, F7, F8 остаются частично/полностью открытыми (§2).
**Минимальный фикс:** переписать §7 как таблицу «F1…F9 → FIXED/PARTIAL/OPEN + ссылка», заменить NUL-байт и восстановить `0d2faa8`. Не блокирует.

**M-3. `p24-post-cutover.md:73` (§6) противоречит §3.**
§6: «P-24 `READY_FOR_REVIEW` **после зелёного полного гейта (§3)**», но §3 (`:40-41`) фиксирует `GATE_EXIT=1`, 2727/2719/8 fail и прямо объявляет прогон невалидным tree-гейтом, перенося авторитет на P-34.
**Минимальный фикс:** «…после зелёного P-34 gate (§7) и независимого ревью». Не блокирует.

**M-4. `p24-post-cutover.md:15`: «stop-лог в cutover-ране» для staging не существует.**
Проверено: в cutover-ране PID 11392 отсутствует в `logs/*`, `reports/*`, `migration-registry.json`; в `logs/switch.log`/`switch-worker.out.log` единственное «staging» — «staging tree stays intact». Отдельного stop-лога/exit-code остановки accepted staging (PID 11392, boot 03:06:13) нет (`p20fix-stop.log` 03:04:34 — предыдущий инстанс). Сам факт остановки подтверждён (PID нет, LAN-листенер снят).
**Минимальный фикс:** «остановлен identity-check до switch; отдельный stop-лог не сохранён; факт подтверждён: PID 11392 отсутствует, LAN-листенер 3080 снят». Не блокирует.

**M-5. `p34-gate.log:1` — F2-процедура не реализована.**
Строка старта содержит только `head=0d2faa8`; нет `git status --porcelain`, нет source-fingerprint и нет строки HEAD на финише (лог обрывается `GATE_EXIT=0`/`GATE_DURATION_S`). F2 требовал precondition+postcondition. Существо (атрибуция ревизии) я проверил независимо и подтвердил (§2 F2), поэтому это не MAJOR, но для следующего канонического гейта процедуру стоит довнести.
**Минимальный фикс:** добавить в gate-runner строки `head/status/fingerprint` на старте и `head/status` на финише (как в M1/t09). Не блокирует.

### NIT

- **N-1.** `cutover/PRE-CUTOVER-REPORT.md:25` — по-прежнему `probe3.json` и «16/16»; принят `probe4` (15 PASS + 1 INFO, 0 mandatory). `:52` — по-прежнему «staging server (PID 19304)» вместо 11392 (F3-остаток).
- **N-2.** `cutover/POST-SWITCH-OWNER-NOTES.md:33` — по-прежнему `…\cutover-20261119-rc5\runs\<timestamp>` (исправлено только в `:35`/`:41`; F6-остаток).
- **N-3.** F7-остаток: `REPORT.md:84`, `REPORT.md:109`, `cutover/PRE-CUTOVER-REPORT.md:170` — «16/16 PASS» вместо «16 checks (15 PASS + 1 INFO), 0 mandatory failures».
- **N-4.** `REPORT.md:103-104` — арифметика P-33: «12 runtime — 7 closure-маркеров по шагам 9/10, 6 `trigger not observed`» = 13; фактически 12 = **6** closure (R-72/79/80/81/82/83) + 6 trigger, а 7-й маркер относится к R-85 **вне** этих 12 (`p26-p33.md:41-43`). Честность «6 trigger не закрыты» при этом верна.
- **N-5.** `OWNER-PACKAGE.md:26` «Cutover-рант» → «ран»; `:57` «камианные» → «кампанийные»; `:49` токен искать в `C:\Users\Dmitry\.dsh\logs\`, но в этом каталоге живого boot-лога с token URL нет (актуальный — cutover-ран `logs/server.out.log`, как верно указано в `POST-SWITCH-OWNER-NOTES.md` §4). `:54` smoke-команда `node <pnpm.mjs> run check` — плейсхолдер (точная форма — DECISIONS L-03); для owner лучше одна copy-paste строка.
- **N-6.** `.work/plan-v0.3/README.md:5` — append-only строка «идут P-24 и M4» не отражает финал (P-24/P-32/P-34/M4 закрыты, статус `READY_FOR_REVIEW`); «Stage 5 не закрыт» в той же строке верно.
- **N-7.** `p24-post-cutover.md:59-61` (§3, F9-нюанс): «MyWork route отвечает MyWork JSON envelope vs control» — фактический Verify зафиксировал 401 MyWork-JSON refusal vs generic text; 200-envelope доказан отдельно P-24 probe. Формулировку можно уточнить, чтобы §3 не читался как 200-check.

## 5. Подтверждено

1. **Cutover реален и жив:** switch PASS 03:54:48→03:55:13, downtime **22.4 s**, verify PASS, registry `cutover:true`; live GUI `http://192.168.31.246:3080` на target checkout `dsh-0.2.2-rc.5` под pinned Node 24.22.1; `127.0.0.1:3080` не отвечает (как заявлено).
2. **Профиль идентичен принятому:** 4 manifest-хеша = маркер `28AE8D7C…`; 12 bundles; 0 skipped; quarantine старого профиля цел (манифесты совпадают с backup- baseline).
3. **HTTP-контракт MyWork на live:** snapshot GET 200 envelope (`panelState:"unavailable"`, `zones:[]`), control 404 `text/plain` (дискриминатор), no-auth 401 MyWork-JSON, HEAD 200, `/` 200 HTML 43 054 B.
4. **P-34 — авторитетный зелёный гейт:** 2746/2746, 0 fail/cancelled/skipped, citation PASS (scope=full), ledger PASS (56 карточек, 0 mismatch), `GATE_EXIT=0`, 1182.3 s; код с момента старта гейта не менялся (`git diff 0d2faa8..HEAD` вне `.work/` = 0).
5. **M0/M1:** single source `scripts/dsh-target.mjs`; CI exact-pin 24.22.1/0.2.2-rc.5 + negative-control Node 22; манифесты `^0.2.2-rc.5`/0.2.0; M1 gate 2707/2707; D-1/F-17-1/F-20-1 присутствуют в `packages/controller/src/{index,dsh-session}.ts` и покрыты тестами (мой прогон 135/135).
6. **M2-числа:** probe4 PASS/0 mandatory; P-20 completed (2/6, 28 токенов, 11 874 metered, tool+sentinel, exit 0); P-21 12/12 + zero ops (15 таблиц) + live/staging untouched; P-22 snapshot 1919 файлов / 688 979 154 B.
7. **M4:** P-25 focused 78/78 + мутации red; P-28 165/165 + мои web-тесты зелёные; P-26 draft index (2 плагина, `^0.2.2-rc.5`, git-source, NOT published); P-33 applied (17 текстовых + 6 closure + 6 trigger-not-observed); ADR-029..031 Proposed.
8. **Границы честные:** Stage 5 не закрыт (REPORT:5-6, OWNER-PACKAGE:13, README:5); `panelState:"unavailable"` заявлен; браузер/визуал не заявлен; публикация не выполнялась (D-08), market state отсутствует; 6 runtime-trigger R-* — `trigger not observed` (не закрыты); статусы `READY_FOR_REVIEW`/`BLOCKED`, self-PASS нет.
9. **Rollback-команда валидна как документ:** `cutover.ps1 -Phase Rollback -OwnerApproved`; default CutoverDir резолвится в единственный реальный ран; path/скрипт на месте.
10. **Гигиена:** 0 реальных токенов в evidence; 0 version-exemptions; R-1 residuals (8) с ownerAction; snapshot/evidence не содержат credentials (`.credentials.yaml` только как hashOnly в `critical-hashes.before.json`).

## 6. Не проверено / границы ревью

1. **Браузер/визуал GUI** не проверялся (нет браузерной сессии): только HTTP/HTML/юниты; рендер/слоты/locale — owner.
2. **SSE, POST, oversized-body 413, trust fences** не перепроверял сам (read-only GET/HEAD); опираюсь на `probe4.json` P-19, `P24-live-probe.json` и `p23-verify-report.json`.
3. **Rollback/Recover фактически не исполнялись** (read-only): проверены команда, пути, наличие quarantine и drill-evidence; исполнение — только по решению владельца.
4. **Fake-model smoke на live** не перезапускался (P-20 — изолированный p20-home; live-инстанс один).
5. **P-21 raw drill-артефакты** (`p21-drill\runs\…`) полностью не перечитывал: опирался на `P21-DRILL-RESULTS.json`, `p21-rollback-drill.md` и summary switch/rollback JSON.
6. **`reports/state-sessions.json`/`state-storages.json`** (455 KB/423 KB) не сверял построчно; pre-freeze snapshot числа совпали по count/bytes.
7. **`.dsh-market/state.json`** отсутствует — version-exemptions проверены по профилю/registry (0), а market-скан неприменим.
8. **Статус приёмки** — за владельцем; PASS в этом отчёте относится к воспроизводимости evidence/exit-кодам, не к приёмке.

## 7. Гигиена

- **Секреты:** скан по evidence (`token=[A-Za-z0-9_-]{20,}`, `?token=`, `dsh-auth-…`, `Set-Cookie`, `authorization:`, `Bearer …`, `sk-…`) — **0** реальных токенов; `?token=` встречается только как `<redacted>`/плейсхолдер (12 вхождений, все в документах/redacted-логах); `Set-Cookie` — только внутри текста ревью. Мой HTTP-пробник не печатал token/cookie; длина токена (43) — единственная метрика.
- **Version-exemptions:** 0 (staging registry:87, cutover registry:324; live profile без exemptions; market state отсутствует).
- **Статусы:** evidence — `READY_FOR_REVIEW` (P-01…P-34) / `PREP`/`BLOCKED` как stop-условие; самоприёмки/PASS-статуса нет; REPORT §9 прямо «evidence, не приёмка».
- **Публикация:** не выполнялась (draft `docs/plugin-market/index.json`, README прямо это декларирует; публикационных артефактов/market state нет).
- **R-1/R-*:** 8 residual entry points записаны с ownerAction; 6 runtime-trigger R-* помечены `trigger not observed` и не закрыты.
- **Дерево:** HEAD `7865b12` (parent `0d2faa8`), tracked-изменений 0, файлов в HEAD 1289; untracked — 6 заранее существовавших записей (`.claude/`, evidence старых кампаний 11-02…11-05), к кампании 29 не относятся.
- **Дефект носителя (NUL):** единственный `p24-post-cutover.md` (offset 8226) — см. M-2.

## 8. Приложение: команды ревьюера (воспроизводимость)

```
# git/tree
git log --oneline -12; git show --stat 7865b12; git diff --name-only 0d2faa8..HEAD
# focused tests (pinned Node v24.22.1)
node --test --test-isolation=none tests/{preflight,doctor-report,runtime,boundaries,ui-attributes,web-p28-ui,web-fail-state,plugin-market,plan-citations-gate,dsh-target}.test.mjs
# live
Get-NetTCPConnection -LocalPort 3080 -State Listen; netstat -ano | Select-String ':3080'
Get-CimInstance Win32_Process -Filter "ProcessId=27264"
Get-FileHash 'C:\Users\Dmitry\.dsh\profiles\web\{package.json,cordis.yml,cordis.patch.yml,pnpm-lock.yaml,cutover-validation.json}'
# manifest
Get-FileHash <each file listed in cutover/SHA256SUMS.txt>   # 22/23 match
# HTTP (GET/HEAD only; token read in-memory, never printed)
token-exchange 303; snapshot 200 envelope; control 404 generic; no-auth 401 JSON; HEAD 200; / 200 HTML 43054 B
```

**Итог:** приёмка владельцу не блокируется; рекомендация — закрыть M-1…M-5 и N-1…N-7 в fix-backlog (или отдельным docs-коммитом), не пере-выполняя cutover/gate.
