# E2-PREP v3 DRAFT — cutover / rollback procedure, MyWork on DSH 0.2.2-rc.5

**Status: DRAFT v3 for Lead review (campaign 29, task-35). NOT ACCEPTED. NOT a staging or cutover artifact.**
Owner: m0-gates. Date: 2026-11-20. Write scope of this draft: `.tmp/cutover-draft/` only (gitignored scratch).
The P-21 owner copies the accepted version into `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/cutover/` and
runs the staging drill S0–S6.

v3 keeps the v2 procedure and implements the Lead decisions **OQ-11…OQ-17** (§2). Nothing here was executed against
the live profile, launcher or processes: only read-only `-Phase Status`, `-DryRun` phases (writes confined to
`.tmp/cutover-draft/dryrun-v3-*`), and `start-target.cmd --version` under an isolated scratch `DSH_HOME`.

## 1. Files

| File | Purpose | bytes | sha256 |
|---|---|---|---|
| `cutover.ps1` | v3 procedure: `Prepare / Switch / Verify / Rollback / Recover / Status` + `-DryRun`, versioned validation-marker gate, disk-headroom check, atomic launcher+profile swap, detached worker, registry (+ frozen-marker/cutover-flag/evidence policy), manual recovery | 103242 | `4a9724a37e23f9b24c53c41e0e5369232cd024be473542ffc6f2a4a3f9d88511` |
| `start-target.cmd` | target launcher: pinned Node 24.22.1 first on PATH, target checkout, explicit pnpm.mjs 11.28.5, **source CLI** (`--import tsx/esm apps/cli/src/bin.ts`) as accepted form, `built` fallback via `DSH_TARGET_CLI_MODE=built`, HEAD guard, refuses the working `DSH_HOME` unless the switch allowed it | 6730 | `40323f103ea293455573dc0b966e04267f9ce92f76c2bd523a3a04c184a2b399` |
| `pnpm.cmd` | shim: `pnpm` by name resolves to the explicit pnpm.mjs under the pinned Node (the first pnpm on the normal PATH is broken; corepack absent) | 1296 | `01aafe68adb08b5b590daa073bd55299612b9c6aba1596d14d53c39f7a26e69b` |
| `cutover-validation.schema.md` | **versioned validation-marker schema (v1)** + producer/consumer contract for P-17/P-19/P-21 + frozen-schema decision (OQ-18/21) | 6087 | `9e99c3ed75097e88a74ae46abedee24992e372ee90e92f6803c93c0f7f8c0c98` |
| `v1/`, `v2/` | archived v1/v2 files for diff/review | — | — |
| `dryrun-v3-evidence.log`, `dryrun-v3-*/` | v3 dry-run transcript and throwaway cutover dirs (evidence) | — | — |
| `fake-v3-*`, `fake-pack/`, `fake-artifacts/` | fixtures for the marker-validation matrix (manifests + fake tarballs + fake boot stderr; no credentials) | — | — |
| `TASK35-REPORT.md` | report draft for Lead | — | — |

## 2. What is new in v3 (Lead decisions OQ-11…OQ-17)

| OQ | Decision | v3 implementation |
|---|---|---|
| **OQ-11** | launcher CLI = `source` form; `built` documented fallback only; record choice in registry | `start-target.cmd` defaults to `source` (verified: prints `0.2.2-rc.5` under pinned node); `-CliEntryMode built` requires `-AllowBuiltCliFallback` and is recorded as fallback; registry has `launcher {cliEntryMode, decision, builtFallbackAllowed, startCommand}` |
| **OQ-12** | do not modify owner shortcuts/desktop; real console entry point = mandatory RESIDUAL with risk wording; keep `-AcceptResidualEntryPoints`; exact one-command start + rollback | entry-point inventory now carries `newStartCommand`, `rollbackCommand`, `residualPolicy`, and each residual has `ownerAction` with the **R-1** wording: the real live entry point is `cmd /k pnpm --dir <old-checkout> dsh web` — *after cutover do not run it; start via `cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"`*. Shortcuts/desktop are listed as accepted residuals, never modified |
| **OQ-13** | versioned `cutover-validation.json` schema; refuse if missing/invalid; finalize keys with runtime-checkout in P-17/P-19 | schemaVersion=1 gate enforces: `stagedProfilePath`, manifest hashes (`package.json`/`cordis.yml`/`cordis.patch.yml`/lock), `myworkPackTarballs[]` SHA256, `bootStderrLog` SHA256, `noSkippedBundles` proof (empty skip list + both MyWork rows active), `p19Acceptance{id,verdict}`, `p21DrillEvidence{id}`, ISO timestamp, `headSha`; full schema in `cutover-validation.schema.md`; `-AllowIncompleteP21Drill` exists ONLY for the P-21 drill itself |
| **OQ-14** | retention/ACL: keep until P-24 + ≥7 days, never auto-delete; 650 MB + ACL note; disk headroom before switch | registry/README record the retention policy; Prepare measures state backup (650.4 MB on 2026-11-20) and writes `reports/disk-headroom.json`; Switch **refuses before stopping anything** when free space < required (state MB + 1024 MB margin) on live or backup volume; `-FreeSpaceOverrideMB` for tests only |
| **OQ-15** | detached worker = `Start-Process pwsh -WindowStyle Hidden -PassThru` + PID file + log; S1 drill must prove survival; Recover covers worker-died | worker PID/log in `reports/<phase>-worker.json`; `-Phase Recover` now detects and handles three states: worker died before the profile swap (launcher-only recovery), during/after the swap (quarantine restore), or an unknown mixed state (refuse + manual note); S1/S6 drill items |
| **OQ-16** | drill must exercise BOTH automatic rollback and explicit `-Phase Recover`, both with hash equality + working old state | README drill S4 (rollback) and S5c/S5d (auto-rollback on injected failure, then Recover parity); rollback/recover verify restored launcher hash equals backup, old profile hashes equal the pre-cutover manifest, and the old baseline answers the generic control response; both write hash-drift/state-loss reports that fail the phase |
| **OQ-17** | state dirs stay in place, untouched by profile swap; covered by backup; P-24 checks MyWork sqlite migration/rollback; no data deletion | `$script:StateDirs = sessions, storages, dsh-mywork, task-board` (+ settings-like files in the critical manifest); profile swap never touches them; Verify and Rollback run `Test-StateDirsUntouched` (a removed file = data-loss failure; additions are legitimate); registry carries the policy; P-24 note in §11 |

## 3. One-command start / switch / rollback (exact lines)

Run from this directory with PowerShell 7. The switch stops the GUI that hosts the current session, so it always runs
as a detached worker and returns immediately (L-04).

```powershell
# 0) read-only preflight — safe any time
pwsh -NoProfile -ExecutionPolicy Bypass -File .\cutover.ps1 -Phase Status

# 1) PRE-CUTOVER (P-22): backup + state robocopy + registry(pre-switch) + entry points +
#    versioned marker validation + disk headroom + retention/window plan. Stops nothing.
pwsh -NoProfile -ExecutionPolicy Bypass -File .\cutover.ps1 -Phase Prepare -OwnerApproved `
     -StagedProfile C:\DSH-Backups\migration-20261119-rc5\home\profiles\web

# 2) SWITCH (one command): detached worker = marker gate -> disk headroom -> registry -> identity stop ->
#    profile quarantine+install -> launcher swap -> start target `web` -> verify(retries) -> auto-rollback on failure
pwsh -NoProfile -ExecutionPolicy Bypass -File .\cutover.ps1 -Phase Switch -OwnerApproved `
     -StagedProfile C:\DSH-Backups\migration-20261119-rc5\home\profiles\web -AcceptResidualEntryPoints

# 3) VERIFY (one command, re-runnable, read-only)
pwsh -NoProfile -ExecutionPolicy Bypass -File .\cutover.ps1 -Phase Verify -CutoverDir <dir>

# 4) ROLLBACK (one command): reverse profile moves + launcher restore + start old + old baseline
pwsh -NoProfile -ExecutionPolicy Bypass -File .\cutover.ps1 -Phase Rollback -OwnerApproved

# 5) LAST RESORT if automatic rollback FAILED or the worker died: mechanised recovery
pwsh -NoProfile -ExecutionPolicy Bypass -File .\cutover.ps1 -Phase Recover -OwnerApproved -CutoverDir <dir>
```

**The one command to start the GUI after the cutover** (also in `reports/entrypoints.json`):

```bat
cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"
```

**The one command to roll back after the cutover** (from a normal terminal):

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File <cutover-dir>\cutover.ps1 -Phase Rollback -OwnerApproved
```

`-DryRun` performs every step against a throwaway directory and never writes live files, stops processes or starts
servers (`Verify` in dry-run records observations as `DRY-RUN`; it does not judge the old live server).

## 4. Staged-profile validation marker (OQ-13 gate)

The staged profile MUST contain `cutover-validation.json` produced by P-17/P-19. The full versioned schema is in
`cutover-validation.schema.md`; the consumer refuses the switch when the marker is missing, unreadable, has an
unsupported `schemaVersion`, or fails any of: path match, `headSha`, four profile manifest hashes, both MyWork 0.2.0
tarball hashes, boot-stderr log hash, no-skipped-bundles proof (empty skip list + both rows active), P-19 acceptance
id/verdict, P-21 drill evidence id (final M3 only), ISO timestamp. It also refuses a staged `package.json` that still
points at MyWork **0.1.0** tarballs (P-18 pending — admission on 0.2.2 would silently skip the bundles).

`-AllowIncompleteP21Drill` exists **only** for the P-21 staging drill, which necessarily runs before the final marker
can cite its own drill id; the final M3 switch refuses such a marker.

## 5. Preconditions before ANY real switch (owner-gated)

1. **P-22 done**: writers stopped, fresh coherent snapshot + restore-check, critical hashes recorded, **owner's explicit
   permission**, cutover window announced (the GUI dies with the switch).
2. **Staging accepted (P-19) and P-21 rollback drill PASS**, with both automatic rollback and `-Phase Recover`
   proven (OQ-16); the validated staged profile carries the §4 marker (P-18 repack/repoint done).
3. **P-17 inventory decisions signed** (zero version exemptions).
4. **Target artifact prepared**: `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` at HEAD `9c2670d3…`, installed+built,
   `verify-dsh-build` PASS; pinned Node 24.22.1 present.
5. **Disk headroom**: Switch computes required = state-backup MB + 1024 MB margin on both live and backup volumes and
   refuses before stopping anything (OQ-14).
6. **Residual entry points reviewed** (§7.5) and accepted with `-AcceptResidualEntryPoints` (OQ-12).
7. **Retention planned**: cutover/quarantine kept until P-24 + ≥7 days, never auto-deleted (OQ-14).

## 6. What each phase does

| Phase | Writes | Stops/starts | Notes |
|---|---|---|---|
| `Status` | nothing | nothing | listener+chain, launcher/dsh-web hashes, launcher CLI decision, live marker presence, staged marker readiness + schema version/P-19/P-21 ids, target HEAD, free space/required MIN, retention, newest results |
| `Prepare` | cutover dir: critical copies, state robocopy + hash verify, registry(pre-switch), entrypoints, marker validation report, disk headroom, window plan | nothing | `-OwnerApproved`; `-SkipStateBackup` for metadata-only; credentials hash-only |
| `Switch` (interactive) | worker PID/log | nothing (worker does) | `Start-Process pwsh -WindowStyle Hidden -PassThru`; prints progress/result paths + rollback command; `-WaitForWorker` for staging |
| `Switch` (worker) | quarantine, live profile (swapped), `.dsh\bin` launcher files, registry (`cutover:true`), reports, optional evidence copy | identity stop, detached start of target | marker gate + headroom BEFORE any stop; fails closed; verification failure → automatic reverse moves + launcher restore; rollback failure → manual-recovery note |
| `Verify` | `reports/verify-report.json` | nothing | retries; listener identity + chain contains target checkout, boot-log silent-skip markers, MyWork envelope vs control route, foreign Origin 403, live profile hashes == marker, **state dirs no file removed (OQ-17)**, completed registry snapshot |
| `Rollback` (worker) | quarantine/failed dirs, live profile, launcher files, registry (`cutover:false`), reports | identity stop, detached start of old | restores are hash-verified; rollback does not depend on the target checkout being healthy; state-dir no-loss check; old baseline verified |
| `Recover` (worker) | same + `reports/recover-result.json` | identity stop, detached start of old | multi-state: worker died before profile swap (launcher-only) / during-after swap (quarantine restore) / unknown mixed (refuse + manual note) |
| `-DryRun` | only `dryrun-v3-*` | nothing | `plans/switch-plan.json` (sequence, marker schema, launcher decision, retention, one-command lines, headroom), plans + reports |

## 7. Operational details

### 7.1 Profile swap / quarantine (OQ-1, OQ-6, OQ-17)
1. live `profiles\web` → `<cutover>\quarantine\profiles\web.pre-cutover-<stamp>` (same-volume rename; robocopy
   `/E /COPY:DAT` + full hash verify fallback, then the source directory is renamed aside, never deleted);
2. validated staged profile → live `profiles\web` via robocopy `/E /COPY:DAT`, every file hash compared with the staged
   tree; the validation marker travels with the profile as proof of the installed set;
3. state dirs (`sessions`, `storages`, `dsh-mywork`, `task-board`) and settings-like files are never replaced.

### 7.2 Launcher (OQ-4, OQ-11)
`.dsh\bin\dsh.cmd` is replaced atomically (stage file + `Move-Item -Force` rename) with a shim that sets
`DSH_TARGET_ALLOW_WORKING_HOME=1`, `DSH_TARGET_CLI_MODE=source`, and calls `.dsh\bin\start-target.cmd %*`.
`start-target.cmd` starts the target directly (no old guard/overlay): pinned node 24.22.1 first on PATH, explicit
pnpm.mjs, full dsh args forwarded, `source` CLI form (the form proven by P-09 boot/staging; `built` = documented
fallback behind `-AllowBuiltCliFallback`). `bin\dsh-web.cmd` is unchanged (delegates); its hash is recorded.

### 7.3 Overlay / backup strategy
The old `.dsh\overlay\repo` overlay is not applied to the target checkout (it restores Russian locale files into the
old working checkout; the target uses the `dsh-rus` plugin per P-17). The live overlay is left untouched; the old
launcher still uses it after rollback. Backups: launcher + profile manifests/lock/patch (hash-verified copies), state
dirs (robocopy + per-file hash), credentials hash-only.

### 7.4 Retention / ACL / disk (OQ-14, OQ-20)
Quarantine + backup are kept **until P-24 acceptance and at least 7 days**, never auto-deleted; deletion is a manual
owner decision with a recorded reason. Size reference: **650.4 MB** state backup in the 2026-11-20 dry run (real size
per run is recorded in `window-plan.json`). ACL: the cutover/quarantine dirs **inherit the owner-only ACL from
`C:\DSH-Backups`**; no credentials are copied. Switch refuses on insufficient free space (state MB + 1024 MB margin).

### 7.5 Entry points and the R-1 residual (OQ-12)
Measured on 2026-11-19: the **real live GUI entry point** is the console command
`cmd.exe /k pnpm --dir C:\Reposit\deepseek-harness\deepseek-harness dsh web` (listener PID 6796 chain:
`node … apps/cli/src/bin.ts web` ← `cmd /d /s /c node …` ← `pnpm.exe` ← `pnpm.exe` ← `cmd.exe /k …` ← `explorer.exe`).
The old checkout is read-only for the campaign, so this cannot be disabled by the cutover:

> **R-1 (residual, mandatory owner note): after the cutover, do NOT run the old command. Start the GUI only with**
> `cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"`. Running the old command launches the OLD 0.2.0 runtime from the old
> checkout (port conflict / two servers / stale sessions).

Also inventoried and left untouched (accepted residuals): stale desktop shortcut to a missing
`.dsh\desktop-launcher\launcher.ps1`; Start-Menu `DeepSeekHarness.cmd` wrapper (separate app); Chrome app shortcut;
`DSH Desktop.exe` shortcuts (user+public). The switch refuses without `-AcceptResidualEntryPoints`; the exact
one-command start and rollback are in §3 and in `reports/entrypoints.json`.

### 7.6 Verification (OQ-17 data guards)
`Verify` and `Rollback` run `Test-StateDirsUntouched`: every file that existed in the Prepare state manifest must still
exist after the switch/rollback (additions are legitimate target writes; a **removed file is a data-loss failure**).
Verify also compares the live profile against the marker hashes and checks the listener chain contains the target
checkout.

### 7.7 Worker / recover (OQ-15)
Switch/Rollback spawn `Start-Process pwsh -WindowStyle Hidden -PassThru` and write `reports/<phase>-worker.json`
(pid, stdout/stderr paths). `-WaitForWorker` lets a staging drill wait for the result. Recover covers the worker-died
cases described in §6. S1 drill must prove the worker survives the GUI death; S6 also proves the recover path.

### 7.8 Registry (OQ-7, OQ-18/OQ-19/OQ-21)
Written BEFORE the switch in the P-17 `migration-registry.json` shape and extended with `launcher` (OQ-11),
`markerSchemaVersion` (OQ-13), `retention` (OQ-14/OQ-20), `policy` (schema freeze, cutover-flag ownership, immutable
evidence copy, P-21 marker lifecycle), `stateDirs` (OQ-17), `stagedProfile` (validated ids/hashes/proofs),
`switch`/`rollback` blocks and disk-headroom; a before-switch snapshot is always taken; immutable copy with
`SHA256SUMS.txt` goes to `-EvidenceDir` (no secrets).

## 8. Dry-run evidence (2026-11-20; live untouched; transcript `dryrun-v3-evidence.log`)

Environment: pinned Node 24.22.1. All writes confined to `.tmp/cutover-draft/dryrun-v3-*`.

| # | Check | Exit | Observation |
|---|---|---|---|
| 1 | PowerShell parse of `cutover.ps1` v3 | 0 | 14.4 K tokens, 102 KB script parses |
| 2 | `-Phase Status` | 0 | listener PID 6796, old launcher `dfbda4d5…`, staged marker readiness (real staging profile has no marker yet → refused readiness), retention/headroom fields |
| 3 | `Prepare -DryRun -StagedProfile fake-v3-ok` | 0 | **marker schema v1 PASS** (`ready:true`, timestamp normalized, both fake tarballs + boot log hashed, P-19/P-21 ids accepted); registry + window plan + entrypoints + headroom written |
| 4 | `Prepare -DryRun -StagedProfile fake-v3-stale` | 0 | REFUSED: "staged profile still points at MyWork 0.1.0 tarballs (P-18 pending)" |
| 5 | `Prepare -DryRun -StagedProfile fake-v3-missing-marker` | 0 | REFUSED: marker missing (P-17/P-19 must produce it) |
| 6 | `Prepare -DryRun -StagedProfile fake-v3-noschema` | 0 | REFUSED: required fields `schemaVersion`, `stagedProfilePath` missing (versioned schema guard) |
| 7 | `Prepare -DryRun -StagedProfile fake-v3-badhash` | 0 | REFUSED: profile hash mismatch for `package.json` |
| 8 | `Prepare -DryRun -StagedProfile fake-v3-bad-tarball` | 0 | REFUSED: mywork-pack tarball not found |
| 9 | `Prepare -DryRun -StagedProfile fake-v3-no-p21` | 0 | REFUSED: `p21DrillEvidence.id` missing — final M3 requires the P-21 drill id |
| 10 | same + `-AllowIncompleteP21Drill` | 0 | PASS (staging-drill-only allowance; final M3 would refuse) |
| 11 | `Prepare -DryRun … -FreeSpaceOverrideMB 100` | 0 | headroom verdict **FAIL** (required 1677 MB, both volumes 100 MB) — Switch would refuse before stopping anything (OQ-14) |
| 12 | `Switch -DryRun` on the validated fixture dir | 0 | 10-step plan with marker schema v1, launcher decision (source/OQ-11), retention (OQ-14), one-command start/rollback (OQ-12), headroom PASS, state-dir guard (OQ-17); nothing stopped/moved/started |
| 13 | `Verify -DryRun` | 0 | observations only, verdict `DRY-RUN` (does not judge the old live server) |
| 14 | `Rollback -DryRun` / `Recover -DryRun` | 0 / 0 | plans recorded; no live action |
| 15 | `Switch` NON-dry without `-OwnerApproved` | **1** | refused before any write; live backup root **not** created |
| 16 | wrapper `start-target.cmd --version` (v3 retained from v2) | 0 | source mode → `0.2.2-rc.5`; built mode → `0.2.2-rc.5`; default DSH_HOME refusal → 2; wrong HEAD → 2 |
| 17 | live integrity after all dry runs | — | listener PID 6796 unchanged; live launcher sha unchanged; no marker in live profile; `C:\DSH-Backups\cutover-20261119-rc5` not created |

An earlier v3 iteration mis-parsed the marker timestamp (PowerShell `ConvertFrom-Json` converts ISO strings to
`[datetime]`); fixed and recorded in the evidence log — found by the dry-run, not in production.

## 9. Stop conditions (abort/roll back, never "continue and see")

invalid/unreadable marker or unsupported schemaVersion; staged `package.json` still 0.1.0 (P-18 pending); wrong or
unverifiable listener identity; target HEAD ≠ `9c2670d3…`; target version ≠ `0.2.2-rc.5`; pinned Node wrong; built CLI
without `-AllowBuiltCliFallback`; insufficient disk headroom; residual old entry points not accepted; missing launcher
backup on Rollback; boot log contains any silent-skip marker; MyWork route answers exactly like the generic control
route; foreign Origin not 403; live profile hashes ≠ marker after switch; **any state-dir file removed** (OQ-17);
worker cannot be started or does not survive the GUI stop (staging decision). Any failure after the swap triggers
automatic Rollback; a failed rollback writes the manual-recovery note.

## 10. Staging drill plan S0–S6 (exact commands; never touches the live system)

Prereq: P-18 done, P-17 execution green, P-19 acceptance recorded, staged profile carries the v1 marker (the P-21 drill
itself runs with `-AllowIncompleteP21Drill`; the final M3 marker is re-emitted with the drill id afterwards). Use the
staging home/port (never 3080 / never `C:\Users\Dmitry\.dsh`).

```powershell
$draft  = 'H:\Repo\DSH-MyWork\.tmp\cutover-draft'
$drill  = 'C:\DSH-Backups\migration-20261119-rc5\cutover-drill-home'     # NEW dir, copy of staging home + launcher layout
$staged = 'C:\DSH-Backups\migration-20261119-rc5\home\profiles\web'
$backup = 'C:\DSH-Backups\migration-20261119-rc5\cutover-drill-runs'     # NEW dir
# S0 read-only status against drill home/port
pwsh -NoProfile -File $draft\cutover.ps1 -Phase Status -LiveHome $drill -Port 3081 -BackupRoot $backup -StagedProfile $staged
# S1 backup only (nothing stopped); ALSO record that the worker binary survives GUI death here (see S6)
pwsh -NoProfile -File $draft\cutover.ps1 -Phase Prepare -OwnerApproved -LiveHome $drill -Port 3081 -BackupRoot $backup -StagedProfile $staged
# S2 switch on the drill home (stops only the process on 3081)
pwsh -NoProfile -File $draft\cutover.ps1 -Phase Switch -OwnerApproved -AcceptResidualEntryPoints -AllowIncompleteP21Drill `
     -LiveHome $drill -Port 3081 -BackupRoot $backup -StagedProfile $staged `
     -LaunchArgs 'web','--host','192.168.31.246','--port','3081','--no-open' -WaitForWorker
# S3 verify (re-runnable, read-only)
pwsh -NoProfile -File $draft\cutover.ps1 -Phase Verify -LiveHome $drill -Port 3081 -BackupRoot $backup -StagedProfile $staged
# S4 ROLLBACK drill (OQ-16): restore profile+launcher, start old, hash equality, old baseline
pwsh -NoProfile -File $draft\cutover.ps1 -Phase Rollback -OwnerApproved -LiveHome $drill -Port 3081 -BackupRoot $backup -StagedProfile $staged -WaitForWorker
# S5 failure injection (each in a FRESH drill copy):
#   a) -TargetCheckout C:\Reposit\deepseek-harness\dsh-0.2.1-rc.5   -> abort BEFORE stopping anything (HEAD guard)
#   b) staged profile without marker / corrupted hash / stale MyWork 0.1.0 -> refuse BEFORE stopping anything
#   c) corrupt a target canary after install -> Verify fails -> automatic Rollback -> rollback-result verdict PASS,
#      hash equality vs reports/critical-hashes.before.json, state dirs no-loss
#   d) (OQ-16) force a rollback failure -> -Phase Recover -> recover-result verdict PASS, launcher hash == backup,
#      old profile hashes equal the pre-cutover manifest, old baseline answers generic 401
# S6 worker survival (OQ-15): during S2 close/kill the launching terminal/GUI-like parent; the detached worker must
#   finish and write reports/switch-result.json; then S5d proves Recover for the worker-died case.
```

Pass criteria: S1/S2/S4 exit 0; `verify-report.json` verdict PASS (or PASS-WITH-AUTH-REFUSAL); rollback AND recover
verdicts PASS with hash equality; after rollback drill-home critical hashes equal the Prepare manifest; both old routes
answer `401 "unauthorized"`; live `C:\Users\Dmitry\.dsh` untouched by every command; P-24 later verifies MyWork sqlite
migration/rollback (OQ-17).

## 11. P-24 data-migration note (OQ-17; not part of this draft)

P-24 must confirm on the cut-over system: `dsh-mywork/state/controller.sqlite` schema is canonical for 0.2.0 (or the
MyWork rollback path restores it), sessions/storages/task-board data are intact, and the old profile's sqlite files in
the quarantine are sufficient for a rollback. No data deletion is performed by the cutover; the state backup +
quarantine are the rollback source.

## 12. OQ-18…OQ-21 — confirmed by Lead (recorded in the draft; see `policy` in the registry)

- **OQ-18 (confirmed):** P-17/P-19 emit exactly the `cutover-validation.schema.md` **schemaVersion=1**; the schema is
  FROZEN until M3. A key rename requires changing the consumer (`Get-StagedProfileValidation`) + the schema doc and
  notifying the Lead. Runtime-checkout receives this requirement in task-27/28.
- **OQ-19 (confirmed):** the `cutover:true` flag is set by the **P-23 worker only after a successful Verify**; the Lead
  owns the P-23 decision. The immutable evidence copy lives in
  `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/cutover/` (post-switch registry + worker log + hash manifest);
  the staging registry remains the source.
- **OQ-20 (confirmed):** retention ends at P-24 acceptance + ≥7 days; the cutover/quarantine dirs inherit the
  owner-only ACL from `C:\DSH-Backups`; deletion only by a separate owner decision. Recorded in `retention`/`policy`
  in the registry.
- **OQ-21 (confirmed):** the P-21 drill runs with `-AllowIncompleteP21Drill`; the final marker is re-emitted with the
  drill id/verdict BEFORE P-22/M3, otherwise the switch correctly refuses.

Remaining open items for the M3 run (not schema changes): exact owner-announced downtime window (D-09), and the
`-EvidenceDir` path handed to the P-23 worker.

## 13. Boundaries of this draft (what was NOT done)

- No live profile/launcher/registry write, no process started/stopped/killed, no overlay/checkout modification.
- Only `-DryRun`, read-only `-Phase Status`, and `start-target.cmd --version` under an isolated scratch `DSH_HOME` were
  executed. Every write stayed under `.tmp/cutover-draft/`; the live backup root was never created.
- No heavyweight build/install; no commit/push. Final version + staging drill + M3 execution are P-21/P-22/P-23 work.

## 14. P-21 rollback drill results (repack3, 2026-11-20) — PASS

- Drill home: `C:\DSH-Backups\migration-20261119-rc5\p21-drill` (old side = full live-profile copy on port 3091;
  staged side = accepted staging profile copy on port 3091, validation marker schema v1, repack3 tarballs
  `2C5E7A11…`/`9E3729C1…`). Live GUI PID 6796 and staging GUI PID 11392 were never touched.
- Switch (repack3): **PASS** — profile quarantine+install 17.5 s, target server up, Verify PASS
  (MyWork route PASS-WITH-AUTH-REFUSAL vs control route, boot log no silent-skip markers, listener chain points at
  the target checkout, profile hashes == marker, state dirs no loss). **Downtime (stop→verified) = 19.1–26.6 s.**
- Rollback: **PASS** — old profile restored from quarantine (rename), old launcher restored hash-verified, old server
  on 3091, old baseline `401 "unauthorized"` for both MyWork/control; hash drift empty, state dirs PASS. 11 s.
- Recover (explicit): **PASS** on the real worker-died-mid-swap state (profile-swap-recovery; moved target profile
  aside, restored quarantine, old baseline 401/401) 10.5 s — OQ-15/OQ-16 parity exercised.
- Failure injection: wrong target HEAD (dry) → exit 1, listener unchanged; corrupt validation marker (non-dry) →
  exit 1 BEFORE any stop, listener unchanged; boot-breaking corrupted staged bundle → Verify failed after the switch →
  **automatic rollback PASS**, old server restored (40.6 s incl the injected 40 s boot wait).
- Fixes found by the drill (all committed to this draft): D-1 pre-switch failures must not trigger a rollback
  (`$swapStarted` guard + interactive preflight); D-2 state-manifest byte sum (Measure-Object on dictionaries) crash;
  D-3 `-LaunchArgs` never reached the detached worker; D-4 `--no-open` cannot be passed through `-LaunchArgs`
  (dedicated `-NoOpen`); D-5 robocopy followed profile junctions and hung profile install (now `/E /XJ /MT:8`
  + junction recreation); D-6 `-ProbeHost` for LAN-bound servers (verify probed 127.0.0.1 while the server bound the
  concrete LAN address).
- Final marker for M3 carries repack3 tarball SHA-256, the p20fix boot stderr log hash, P-19 repack3/probe4 PASS and
  the P-21 drill id/verdict; repo HEAD recorded additively as `repoHead` (frozen schema v1: `headSha` stays the DSH
  target commit; extra fields are additive and ignored by older readers).
