# P-17 execution — staged install + 0.2.2 boot, MyWork active (no skipped bundles)

**Срез:** E2/M2, plan task P-17 (execution); board `task-27` (fix found here: `task-39`, F-17-1).
**Исполнитель:** teammate `runtime-checkout`. **Дата:** 2026-11-20 02:01–02:40 +05.
**Статус: `READY_FOR_REVIEW`** (приёмка — owner). `cutover:false`; live-профиль не использован и не изменён (read-only источник для `patches/`).
**Staging root:** `C:\DSH-Backups\migration-20261119-rc5` (изолированный `home\profiles\web`). **tarball'ы:** repack от HEAD `93b972e` (`p18-repack.md`).

## 0. Итог (final = после F-17-1 fix)

| Проверка | Результат |
|---|---|
| profile install (pnpm 11.28.5, CWD=staging profile) | **exit 0**, 6.5 s (clean reinstall после repack; первый install на pre-fix tarballs − 4.2 s) |
| `--dump-config` (DSH_HOME=staging) | **exit 0**; `mywork-controller`+`mywork-web` rows present, `disabled:false`; **0** `skipping profile bundle`; stderr пуст |
| real mount через launcher `runProfile` (тот же путь, что `dsh --profile web`) | **exit 0** (8.0 s, graceful shutdown); оба MyWork row **state=2 ACTIVE**; **`runtime.registered=true`, `hostPreflight.refused=false`**, `versionClass=tested`, `hostVersion=0.2.2-rc.5`, `sessionReader=observeSession`; diagnostics: только `host-service-optional-missing:productTelemetry` (optional) |
| staged artifacts == tarball | controller `lib/index.js` SHA256 `E980D71F…6028` = packed; web `lib/client.js` SHA256 `D42AB1FC…6183` = packed (проверено после clean reinstall) |
| no skipped / no exemptions | skipped markers 0; ни одного version-exemption; единственное решение по несовместимости — D-04 inventory (P-17 PREP) |

## 1. Что сделано

1. **`patches/` live → staging** (read-only источник `C:\Users\Dmitry\.dsh\profiles\web\patches`, Lead-approved): 2 файла скопированы, SHA256 записаны; staging `pnpm-workspace.yaml` уже ссылался на `patches/dsh-opencode-go-usage@0.4.0.patch` (файла не хватало — устранено).
2. **`backup-live-home` расширен** (P-21 rollback data): `patches/` + `SHA256SUMS-patches.txt`
   (`dsh-opencode-go-usage@0.4.0.patch` = `94425B8E…9CF`, второй файл `.unused` = `137C56FF…1F01`).
3. **staging `package.json` repoint**: `@dsh-mywork/{controller,web}` `file:` → `C:/DSH-Backups/migration-20261119-rc5/mywork-pack/*-0.2.0.tgz`; pre-repoint копия в `logs/p17-exec-package.json.pre-repoint.bak`; bundles = 12; JSON parse ok.
4. **install**: явный `pnpm@11.28.5` (`node <pnpm.mjs> install`, CWD=staging profile, `npm_execpath`=этот mjs, pinned Node 24.22.1 первым в PATH, TEMP/TMP вне repo). Первый прогон (pre-fix tarballs) exit 0 4.2 s. После repack fix-версии pnpm `install` сказал «Already up to date» при том же `file:` пути — **изменённый tarball не переустановился**; поэтому выполнен **clean reinstall** (удалены только staging `node_modules` + `pnpm-lock.yaml`): exit 0 6.5 s, сходимость зависимостей по решениям §3 (modsearch 5.10.14, dshmarket 1.73.21, subagent links 0.2.2-rc.5, dsh-opencode-go-usage 0.4.0 patch применён). Warning: pnpm 11.28.5 игнорирует `pnpm-workspace.yaml` setting `permissions` (не критично; записано).
5. **`--dump-config`**: exit 0 (log `p17-dumpcfg.out.log`, stderr `p17-dumpcfg.err.log` — 0 байт в final run).
6. **boot**: CLI detached не даёт graceful exit 0 на Windows (SIGTERM/SIGINT не доставляются как JS-события в detached console app), поэтому использован драйвер, вызывающий **ту же launcher-функцию `runProfile`**, что и `dsh --profile web`, с capture stdout/stderr и graceful `shutdown.shutdown(0)` → exit 0. Форма явно зафиксирована в registry и здесь (это граница P-17, HTTP/LAN-приёмка = P-19).

## 2. F-17-1 (найден здесь, fix — task-39) — ordering inversion

**До fix:** обе MyWork row `state=2 ACTIVE`, все host-сервисы present at settle, но `runtime.registered=false`, отказ `session-service-missing`, preflight `REFUSED (missing-required-service:sessionController,connection)`. Причина: 0.2.2 web-app отдаёт `sessionController/webserver/web-runtime/connection` из `web-startup` только после launcher-commit `appReady`, а profile-rows монтируются раньше; `mountDshRuntime` был one-shot. Board-маршруты переживали (уже `ctx.inject(['webServer','connection'])`).
**Fix (commit `93b972e`):** `mountDshRuntimeWhenHostReady` → `ctx.inject([...HOST_REQUIRED_SERVICES])`; transient честный report при mount, финальный пере-вычисляется и re-emit; тесты + mutation red/restore (63/63 focused, mutation exit 1, lib byte-identical). Подробности — `p13-preflight.md` §8.
**После fix:** boot report `runtime_registered=True`, `refused=False`. В boot stderr остаётся **одна** строка `dsh-mywork: host preflight REFUSED (missing-required-service:sessionController,connection)` — это честный **transient mount-time** report (до `appReady`), он перекрывается финальным non-refused report и doctor accessor; после fix не влияет на адаптеры/маршруты. Отмечено как известный шум, кандидат на косметику в P-19/P-25 (не ослабление E-03: transient=refused, final=true).
**Pre-fix evidence сохранён**: `p17-boot-report-prefix-f17-1.json`, `p17-boot-prefix*.redacted.log`.

## 3. F-17-2 (не этот срез) — stale subagent patch rows

Pre-fix dump-config stderr содержал 5 «patch entry not found» (`subagents-service`, `subagent-provider-antigravity(-claude)`, `tool-subagent-antigravity(-claude)`); 0.2.2 base монтирует `subagent`/`tool-subagent`/`tool-subagent-fork` с другими id. Передано m0-gates как `task-40`; в final-прогоне dump-config **stderr пуст** (правка staging patch выполнена вне этого среза; атрибуция — task-40). В evidence зафиксировано как owner-visible follow-up, без exemptions.

## 4. Команды / exit codes / логи (все сохранены в `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/`)

| Шаг | Exit | Лог (evidence) | SHA256 лога |
|---|---|---|---|
| clean reinstall (fixed tarballs) | **0** (6.5 s) | `p17-install.log` (+`.err.log`) | `9844AE98…D945` |
| dump-config | **0** | `p17-dumpcfg.out.log` 50 617 B / `.err.log` 0 B | `4C9C875B…5449` / `E3B0C442…B855` (empty) |
| boot driver (mount + graceful stop) | **0** (8.0 s; bootSettled 4 707 ms) | `p17-boot2.out.redacted.log` / `p17-boot2.err.redacted.log` / `p17-boot-report.json` | `23C820D7…259A` / `55427C78…EBCB` / `60E187F3…EF44` |
| pre-fix (blocked) boot | 0 (mount ok, runtime refused) | `p17-boot-prefix-redacted.log` / `…err.redacted.log` / `p17-boot-report-prefix-f17-1.json` | сохранены для F-17-1 |

**Security:** стaging boot лог содержит одноразовый auth-URL с `?token=…`; все evidence-копии **отредактированы** (`token=<redacted>`), скан evidence-дерева: 0 token-паттернов; URL в evidence записан без токена. Логи с токеном остаются только в staging `logs/` (не коммитятся).

**Registry:** `migration-registry.json` обновлён — `execution` (install/dumpConfig/boot/findings), staging profile hashes, установленные tarball SHA256, `cutover:false`; boot report hash и no-skip proof записаны.

## 5. Границы

- **P-19** (не здесь): HTTP/SSE-маршруты, MyWork JSON envelope vs generic 401, auth Host/Origin, LAN/pairing, locale, лимиты, fail-state.
- Cutover не выполнялся; live `C:\Users\Dmitry\.dsh` не изменялся (read-only источник patches). `cutover:false`.
- Boot-форма — launcher `runProfile` (CLI-эквивалент), не detached CLI: обоснование в §1.6/registry (Windows signal delivery); при P-19 staging-GUI будет запускаться `start-staging.cmd`-формой.
- ui fail-state render (commit `4f7fd0f`) входит в tarball'ы этого repack (cutover-набор) — отмечено в `p18-repack.md`.

## 6. Post-F-20-1 staging reinstall + reboot (repack 3, HEAD `6147585`)

P-20 rehearsal обнаружил F-20-1 (raw `ctx.sessions` без inject на Cordis 4.1.0 → любой model request падал). После фикса и **repack 3** (`p18-repack.md` §5) staging пересобран и снова поднят — это текущее staging-состояние для P-19 re-probe Lead'а:

| Шаг | Exit | Наблюдение |
|---|---|---|
| identity-check stop прежнего staging | — | PID `19304` из `logs/p19-boot.pid`: exact CLI cmdline (`apps/cli/src/bin.ts --profile web --port 3081`), pinned node.exe, listener `192.168.31.246:3080` принадлежал этому PID → остановлен; live GUI PID `6796` (`0.0.0.0:3080`) не тронут |
| clean reinstall staging profile из repack 3 | **0** (6.1 s) | `node_modules`+`pnpm-lock.yaml` удалены, установка pnpm 11.28.5; installed controller `lib/index.js` SHA256 `6A5B6565…A827` = packed |
| `--dump-config` (staging DSH_HOME) | **0**, stderr **0 B** | `mywork-controller`, `mywork-web` present, disabled:false; 0 skipped |
| long-lived boot (same P-19 CLI form) | running | `BOOT_PID=11392`, `192.168.31.246:3080` listening, stderr: только transient mount-time `host preflight REFUSED` (honest pre-`appReady`, superseded финальным report) + listening line; `skipping profile bundle` markers **0** |
| staging unchanged during P-20 | — | hash манифестов `profiles/web` до/после P-20: **diff=0**; live manifests == backup hashes |

PID файлы: `logs/p19-boot.pid` = `11392` (новый staging, pre-fix значение сохранено как `p19-boot.pid.pre-f20fix`), `logs/p20fix-boot.pid`, boot-логи `logs/p20fix-boot.out.log|err.log`, dumpcfg `logs/p20fix-dumpcfg.*`, install `logs/p20fix-install.*`. Live GUI / порт 3080 (0.0.0.0) не останавливались. Token в raw boot-логе остаётся staging-only и в evidence не коммитится (redacted копии — в `p20-canary.md` §5).
