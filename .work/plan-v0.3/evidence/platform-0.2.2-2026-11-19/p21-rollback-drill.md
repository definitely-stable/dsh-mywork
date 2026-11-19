# p21-rollback-drill — P-21 rollback drill on staging (repack3): PASS

**Slice:** E2/M2, plan task P-21 (board task-30). **Owner:** m0-gates. **Date:** 2026-11-20 03:19–03:42 +05.
**Status:** `READY_FOR_REVIEW` (owner acceptance for M3). **Result: drill PASS; rollback mechanics proven on the final
repack3 artifacts.** Live GUI (`0.0.0.0:3080`, PID 6796) and the staging GUI (`192.168.31.246:3080`, PID 11392) were
never stopped or modified.

---

## 1. Final artifacts under test (repack3, HEAD `c07ed24`; F-20-1 fix `6147585` included)

| Artifact | Value |
|---|---|
| controller tarball | `C:\DSH-Backups\migration-20261119-rc5\mywork-pack\dsh-mywork-controller-0.2.0.tgz` — 576532 B — SHA256 `2C5E7A1155D6FE1A0D6A4043D228C7F58BE3AC9EBC77ED6EBA200CA0CE59535F` |
| web tarball | `…\dsh-mywork-web-0.2.0.tgz` — 63687 B — SHA256 `9E3729C1048D223A6B9FF3DC9AA5B622CE74641D0DC4F8A48F11EDBE5AB7BB61` |
| staging profile hashes | `package.json` `278857DE…`, `cordis.patch.yml` `FAA3F6CF…`, `cordis.yml` `C300DCF2…`, `pnpm-lock.yaml` `937CEE96…` |
| staging GUI | PID 11392, `192.168.31.246:3080` (untouched) |
| repo HEAD at marker | `c07ed24` (`6147585` = the F-20-1 code commit inside) |

## 2. Drill stand (isolated; not live)

- `C:\DSH-Backups\migration-20261119-rc5\p21-drill\` (staging tree, new): `home\` = drill "live home"
  (old side: copy of the live `.dsh\profiles\web` incl. node_modules, launcher stand-in, state seed);
  `staged-profile\` = **copy of the accepted repack3 staging profile** (webserver bind retargeted to drill port 3091)
  + drill `cutover-validation.json` schema v1; `runs\` = cutover directories; `home.orig\` = pristine snapshot.
- Drill port **3091** (free; live/staging keep 3080). All HTTP probes use the concrete LAN host via new `-ProbeHost`.
- Old-side launcher is a safe stand-in wrapper (pinned Node + working-checkout source CLI, **no** dsh-guard/overlay)
  because the real live GUI is started by a manual console command; it is byte-restored on rollback, and it never
  writes into the working checkout.
- State dirs: `dsh-mywork` copied from staging (sqlite seed); `sessions`/`storages`/`task-board` are small synthetic
  seeds — the drill tests mechanics, not data volume (full-data copy is P-22 freeze territory).

## 3. Results matrix

| # | Step | Command (abridged) | Exit | Observation |
|---|---|---|---|---|
| S0 | Status (read-only) | `cutover.ps1 -Phase Status -LiveHome …\p21-drill\home -Port 3091 -ProbeHost 192.168.31.246` | 0 | old drill listener found; target HEAD `9c2670d3…`; marker schema v1 checked; retention/headroom shown |
| S1 | Prepare -DryRun | `-Phase Prepare -DryRun …` | 0 | plan only; nothing written outside scratch |
| S1b | Prepare | `-Phase Prepare -OwnerApproved …` | 0 (3.5 s) | registry before switch; 11 critical files hash-copied; state dirs robocopied+hash-verified; marker PASS (schema v1, `-AllowIncompleteP21Drill` for the drill); headroom 1027 MB required / ~50 GB free |
| S2 | **Switch** | `-Phase Switch -OwnerApproved -Detached -WaitForWorker -AcceptResidualEntryPoints -NoOpen -AllowIncompleteP21Drill` | **0 (22 s)** | **PASS**: identity-verified stop (PID logged), live-profile quarantine=rename, staged profile installed + full hash verify (17.5 s), launcher atomic shim swap, target server up, **Verify PASS** (listener chain contains target checkout, boot log no silent-skip markers, MyWork route `PASS-WITH-AUTH-REFUSAL` vs control (401 MyWork JSON), foreign Origin posture PASS, profile hashes == marker, state dirs no-loss. **Downtime stop→verified = 19.1 s** (first cycle 26.6 s); `switch-result.json` `success=true` |
| S3 | Verify (independent, read-only) | `-Phase Verify …` | 1* | *The target server had already been killed by an operator job cancellation of the drill shell (the detached server was a grandchild of that shell), so the independent re-verify saw no listener. Not a product failure: the switch's own Verify passed (above) and the same report lives in `verify-report.json`; a re-run is possible only after another switch. |
| S4 | **Rollback** | `-Phase Rollback -OwnerApproved -Detached …` | **0 (11 s)** | **PASS**: stopped target, moved target profile aside, restored quarantined old profile by rename, restored launcher byte-for-byte (hash-verified), old server listening on 3091, old baseline `401 unauthorized` for MyWork/control; `rollback-result.json` verdict PASS, `hashDrift=[]`, state dirs PASS |
| S4' | **Recover** (explicit, OQ-16) | `-Phase Recover -OwnerApproved -Detached …` | **0 (10.5 s)** | **PASS** on the real **worker-died mid-swap** state: `recoveryMode=profile-swap-recovery`, moved target profile aside, restored quarantine, launcher hash-verified, old baseline 401/401 |
| F1 | wrong target HEAD (before-stop guard) | `-Phase Switch -DryRun -TargetCheckout C:\…\dsh-0.2.1-rc.5 …` | **1** | refused at HEAD/version preconditions; old drill listener PID unchanged (7708) |
| F2 | corrupt validation marker (before-stop guard) | `-Phase Switch -OwnerApproved` with tampered marker hash | **1** | refused by the versioned marker gate **before any stop/swap**; listener PID unchanged (7708); marker restored afterwards |
| F3 | **auto-rollback after switch** (boot-breaking corrupt staged bundle) | `-Phase Switch … -PortTimeoutSec 40 -VerifyAttempts 2` | **1 (40.6 s)** | target boot could not serve the port → failure after the swap → **automatic rollback PASS** (`switch-result.json`: `success=false`, `rollback=PASS`, error `verification failed after the switch`), old server restored (new PID 10540); corrupted artifact restored |

Round-trip hash equality: after the final rollback/recover, **12/12** critical files (launcher set + profile manifests /
lock / patch / generated cordis.yml) match `reports/critical-hashes.before.json`, **drift = []** (node_modules is not
hashed, per drill rule). **Zero staged operations/open claims/stale leases** in the drill `controller.sqlite` after the
drill: all 15 state tables (`controller_lease`, `claim_intent`, `admission_hold`, `board_operation`, `plan_mutation`,
`plan_mutation_step`, `review_claim`, `attempt`, `artifact_publish`, …) count **0**.

## 4. Live / staging untouched (before vs after, hashes + listeners)

| Surface | Value after drill | Verdict |
|---|---|---|
| live profile `cordis.patch.yml` | `10EC336D9DDC0C41A6908D23717978F5995C1A80B51D7954CF670BB3183BE4D2` (unchanged) | PASS |
| live launcher `bin\dsh.cmd` | `DFBDA4D5643105DDE8452DF0FB3EBC267572491F176739F7AC8DC21F94F99E5A` (unchanged) | PASS |
| live GUI listener | `0.0.0.0:3080` PID **6796** (unchanged, never stopped) | PASS |
| staging GUI listener | `192.168.31.246:3080` PID **11392** (unchanged, never stopped) | PASS |
| staging profile hashes | package `278857DE…`, patch `FAA3F6CF…`, cordis.yml `C300DCF2…`, lock `937CEE96…` (unchanged) | PASS |

## 5. Timings / downtime estimate (for P-22/P-23)

- Prepare (backup small state, registry, marker): **3.5 s**.
- **Switch downtime (identity stop → target verified): 19.1 s** (repack3 cycle2; earlier repack2 cycle 26.6 s) —
  sub-steps: stop 0.97 s, profile quarantine+install+verify 17.4 s, launcher 0.05 s, target boot 7.3 s, verify 0.9 s.
- Rollback: **11 s**; explicit Recover: **10.5 s**.
- Auto-rollback worst case with an injected boot failure: **40.6 s** (incl. the 40 s port wait; real boot failures on
  M3 are expected to fail faster, but budget ≤60 s).
- **Recommended M3 downtime budget: ≤120 s** (includes owner window for boot/verification variance), with a ≤60 s
  auto-rollback worst case.

## 6. Defects found by the drill and fixed in the final script (all in `cutover.ps1` v3 final)

1. **D-1** pre-switch failures (wrong HEAD, invalid marker, headroom, stranger on the port) triggered a *rollback* that
   would stop an innocent process. Fixed: `$swapStarted` guard (rollback only after the GUI is about to be stopped) +
   full interactive preflight before a detached worker is spawned.
2. **D-2** state-manifest byte sum crashed on OrderedDictionary (`Measure-Object bytes`) — first real state-dir
   backup failed; fixed with explicit key sums (has worked in every later run).
3. **D-3** `-LaunchArgs` were not forwarded to the detached worker (target launched with defaults). Fixed.
4. **D-4** `--no-open` cannot be passed via `-LaunchArgs` on a `pwsh -File` command line; new dedicated `-NoOpen`
   switch appends it.
5. **D-5** profile install used recursive/junction-following copy → hung (the first attempt, >20 min, published as an
   operator observation). Fixed: `Copy-TreeWithJunctions` = robocopy `/E /XJ /COPY:DAT /R:1 /W:1 /MT:8` + recreate
   directory junctions; profile install now **17.4 s** for the 25 MB staging profile, <60 s target met.
6. **D-6** verify probed `127.0.0.1` while the server binds a concrete LAN address; new `-ProbeHost` (drill/staging:
   `192.168.31.246`).

## 7. Final validation marker (emitted into the accepted staging profile after the drill PASS)

- Path: `C:\DSH-Backups\migration-20261119-rc5\home\profiles\web\cutover-validation.json`
  (copy: `.work/.../evidence/platform-0.2.2-2026-11-19/cutover/cutover-validation.json`).
- SHA256: **`28AE8D7C5027DECE4983F29910CD6C27A49FC9F7023CBC1FDDEF89793B898C15`**.
- Contents: `schemaVersion=1`; `stagedProfilePath`; profile manifest hashes (`278857DE…` / `C300DCF2…` / `FAA3F6CF…` /
  `937CEE96…`); `myworkPackTarballs` repack3 `2C5E7A11…` / `9E3729C1…`; `bootStderrLog` = redacted
  `logs\p20fix-boot.err.redacted.log` SHA256 `55427C78…`; `noSkippedBundles` proof (both rows active, no skips);
  `p19Acceptance {id: task-28/P-19 repack3 probe4 PASS, verdict: PASS}`;
  `p21DrillEvidence {id: P21-DRILL-20261120-033652, verdict: PASS}`; ISO timestamp; `headSha=9c2670d3…` (target DSH
  commit); additive `repoHead=c07ed24`.
- Validated by the frozen consumer: `cutover.ps1 -Phase Status -StagedProfile <staging profile>` →
  `staged profile validation: PASS (schema v1)`; `stagedProfile.ready=True`, errors empty.
  `-AllowIncompleteP21Drill` is no longer needed for M3.

## 8. Final deliverables (repo evidence)

`.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/cutover/` with `SHA256SUMS.txt`:

| File | bytes | sha256 |
|---|---|---|
| `cutover.ps1` (v3 final, D-1…D-6 fixes) | 110651 | `496f23c45010687cba3a9ae243ff623eb2884b1174d9714cc6ef4a81497e10de` |
| `start-target.cmd` (absolute source-CLI entry for listener identity) | 6901 | `e8372129574b5fe31d43dd4a5f2dcb10b595bc74370e0a505c80241a6c8c3567` |
| `README.md` (v3 + P-21 results section) | 28636 | `4311d2d1ae6345c6a4b1388369a405ecaf886e5efc80d05f9bca55e571f8355e` |
| `cutover-validation.schema.md` (v1 + additive `repoHead` note) | 6435 | `722bf12b610a80eb0c1a89b94e572d540103f91a487b8df4c6607a5cde67759e` |
| `pnpm.cmd` (explicit pnpm.mjs shim) | 1296 | `01aafe68adb08b5b590daa073bd55299612b9c6aba1596d14d53c39f7a26e69b` |
| `MANUAL-RECOVERY.md` (template) | 1139 | `4108eb99c2aa6563fa62307e133eea52f0fee54ac300a9877a8db9fe643868aa` |
| `cutover-validation.json` (marker copy) | 1883 | `28ae8d7c5027dece4983f29910cd6c27a49fc9f7023cbc1fddef89793b898c15` |

Raw drill artefacts (staging tree, not repo): `C:\DSH-Backups\migration-20261119-rc5\p21-drill\` with
`PHASE2-SETUP.json`, `P21-DRILL-RESULTS.json`, per-run `cutover-*` dirs (`reports/switch-result.json`,
`verify-report.json`, `rollback-result.json`, `recover-result.json`; timings/hashes above), pristine `home.orig`, and
archived `evidence\attempt1-worker-died-repack2-*`. Scratch logs: `.tmp/cutover-draft/p21/` (drill-evidence2.log,
setup/phase2 logs, injected-failure logs; redacted).

## 9. Exact one-command lines (for P-22/M3)

Switch (one command; detached worker; PRODUCTION values):
```
pwsh -NoProfile -ExecutionPolicy Bypass -File <cutover-dir>\cutover.ps1 -Phase Switch -OwnerApproved `
     -StagedProfile C:\DSH-Backups\migration-20261119-rc5\home\profiles\web -AcceptResidualEntryPoints
```
Rollback (one command):
```
pwsh -NoProfile -ExecutionPolicy Bypass -File <cutover-dir>\cutover.ps1 -Phase Rollback -OwnerApproved
```
Recover (only if auto-rollback FAILED or the worker died):
```
pwsh -NoProfile -ExecutionPolicy Bypass -File <cutover-dir>\cutover.ps1 -Phase Recover -OwnerApproved -CutoverDir <dir>
```
Start GUI after the cutover (also in `reports/entrypoints.json`):
```
cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"
```

## 10. R-1 residual (mandatory owner-visible note)

> **R-1:** the real live entry point is the console command
> `cmd /k pnpm --dir C:\Reposit\deepseek-harness\deepseek-harness dsh web` (outside the cutover's writable scope).
> **After the cutover, do NOT run the old command** — start the GUI only with
> `cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"`. Running the old command launches the OLD 0.2.0 runtime from the old
> checkout (port conflict / two servers / stale sessions). The `-AcceptResidualEntryPoints` flag records the owner's
> acceptance of this residual; owner shortcuts/desktop files are not modified by the cutover.

## 11. Open blockers / limitations (honest)

1. **Independent S3 re-verify not captured**: the switch's internal Verify PASS is recorded (`verify-report.json`
   verdict PASS, MyWork route PASS-WITH-AUTH-REFUSAL); the later standalone Verify failed only because the target server
   process had been killed by an operator cancellation of the drill shell. Not a product defect; P-23 should re-run
   `-Phase Verify` after the switch as planned.
2. The drill did not execute the **port-owned-by-stranger** injection or the **corrupt-canary** injection separately;
   the two before-stop refusals (wrong HEAD, corrupt marker) and the after-switch auto-rollback injection cover the
   fail-closed ordering and the reverse path. Documented as not executed (available in the final script).
3. node_modules are not hash-compared (by design; manifests/launcher only). The drill compared 12 critical files.
4. The old-side launcher is a drill stand-in wrapper (no guard/overlay) rather than the literal live launcher chain;
   rollback byte-restores the stand-in and starts the old runtime from the working checkout without modifying it.
5. `/COPYALL` could not be used (no admin Manage Auditing right); copies use `/COPY:DAT` + junction recreation; ACL
   inheritance is documented in README §7.4 and the cutover dir inherits from `C:\DSH-Backups`.
6. The drill verified the MyWork route via the 401 MyWork JSON envelope path (no staging launch token was used);
   the 200-envelope/SSE path is covered by the accepted P-19 repack3 probe4 evidence.

## 12. Status

`READY_FOR_REVIEW` — P-21 rollback drill **PASS** on the final repack3 artifacts: switch+verify PASS (downtime 19.1 s),
rollback PASS (11 s, hash equality), explicit Recover PASS (10.5 s), auto-rollback PASS after an injected post-switch
failure, before-stop refusals PASS, zero staged ops/claims/leases, live and staging untouched. Owner acceptance of M3
belongs to the Lead.
