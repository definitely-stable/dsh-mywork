# P-09 — checkout DSH 0.2.2-rc.5 + full build + clean boot

**Slice:** E1 / M1, plan task P-09; board task `task-2`.
**Owner (executor):** teammate `runtime-checkout`. **Date:** 2026-11-19 ~22:45–23:03 +05:00.
**Status: `READY_FOR_REVIEW`** (never PASS — acceptance belongs to the owner).
**Evidence root:** `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/p09-dsh-build/` (L-01).
**Write scope used:** new external dir `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` + this evidence dir. No MyWork source files were edited.

## 1. Dependency / baseline check

- `task-2` had no `blocked_by` at claim time (revision 2); claim via CAS succeeded → `in_progress`.
- MyWork baseline: branch `stage5/board-surface`, HEAD `e990018` (unchanged during the slice; P-09 is external-checkout only).
- Protected paths verified before/after: working checkout `C:\Reposit\deepseek-harness\deepseek-harness` HEAD `639ed015397290b3745d163aafe02ffee4aa3f84`, 22 dirty entries before clone and 22 after build (unchanged); staging `dsh-0.2.1-rc.5` HEAD `b830ec950faba0a46dda564be3e2d854afed94f1`, clean tree (only its pnpm 11.28.5 binary was executed read-only); live profile `C:\Users\Dmitry\.dsh` not referenced — every DSH process used an explicit isolated `DSH_HOME` under `%TEMP%`.
- No dependency artifacts were required (P-09 is the source of runtime truth for P-10/P-11; both remain blocked until this slice).

## 2. Checkout — exact SHA

Source: local working repo (allowed read-only source per task): `git clone --no-checkout C:\Reposit\deepseek-harness\deepseek-harness C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5`, then `git -C <dst> checkout analysis-dsh-v0.2.2-rc.5`. No GitHub fetch was performed (local repo has no `dsh-v0.2.2-rc.5` ref; it carries `analysis-dsh-v0.2.2-rc.5`, which resolves to the same commit; the clone's `origin` is the local repo path).

| Fact | Value |
|---|---|
| HEAD | `9c2670d3bce5275e0d1610272958121af87787bb` |
| Tag used (detached) | `analysis-dsh-v0.2.2-rc.5` |
| HEAD subject | `Merge pull request #8728 from deepseek-harness/worktree-release-dsh-0.2.2-rc.5` |
| Tree | clean (`git status --porcelain` empty before install and after build; no local commits) |
| repo version / app-boot / cli | `0.2.2-rc.5` / `0.2.2-rc.5` / `0.2.2-rc.5` |
| packageManager | `pnpm@11.28.5`, lockfileVersion `9.0` |

Log: `clone.log` (`CLONE_EXIT=0 DURATION_S=0.4`; `CHECKOUT_EXIT=0`).

## 3. Commands, exit codes, durations (full detail in logs)

Environment for every step: pinned Node **v24.22.1** (`C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe`) first in `PATH`; pinned Node for MyWork remains system-forbidden; `TEMP=TMP=C:\Users\Dmitry\AppData\Local\Temp`; `npm_execpath` = the pnpm 11.28.5 `pnpm.mjs` path; CWD = the target checkout.

| # | Command | Exit | Duration | Log |
|---|---|---|---|---|
| 1 | `git clone --no-checkout <working-repo> <dir>` + `git checkout analysis-dsh-v0.2.2-rc.5` | 0 | 0.4 s | `clone.log` |
| 2 | `"<node>" "<pnpm 11.28.5>/bin/pnpm.mjs" install --frozen-lockfile --reporter=append-only` | **0** | **126.1 s** | `install.log` |
| 3 | `"<node>" "<pnpm>/bin/pnpm.mjs" run build` (= `tsx scripts/build.ts`) | **0** | **465.8 s** | `build.log` |
| 4 | `"<node>" --import tsx/esm apps/cli/src/bin.ts --profile p09-clean --from-default-profile sdk-minimal --dump-config` | 0 | 1.6 s | `boot-dump-config.log` |
| 5 | `"<node>" --import tsx/esm apps/cli/src/bin.ts --profile p09-clean` (stdin = NUL; `DSH_HOME` isolated) | **0** | **9.4 s** | `boot.log` (+ empty `boot.out.log`/`boot.err.log`) |
| 6 | `"<node>" scripts/verify-dsh-build.mjs --dsh-checkout C:\...\dsh-0.2.2-rc.5` (MyWork P-03 gate @ `e990018`) | **0** | 2.0 s | `verify-dsh-build.log` |

pnpm 11.28.5 source: the read-only staging checkout already carries it in its pnpm virtual store: `C:\Reposit\deepseek-harness\dsh-0.2.1-rc.5\node_modules\.pnpm\pnpm@11.28.5\node_modules\pnpm\bin\pnpm.mjs` (`node <pnpm.mjs> --version` → `11.28.5` when CWD = the target checkout). `corepack` is absent; system Node 26.13.0 was never used. **Reproducibility note:** invoking that same `pnpm.mjs` from `H:\Repo\DSH-MyWork` prints `12.4.2` — pnpm self-switches to the nearest `packageManager` (`MyWork` declares `pnpm@12.4.2`), so the working form requires CWD inside the DSH checkout (or a `--dir` equivalent).

### Full build gate result (log `build.log`)

`run-gates: build running 10 gate(s) with 8 worker(s) ...` →
`run-gates: 10 passed, 0 failed, 0 skipped in 459.72 s`; `build: recorded 371 client artifact(s) with 2 public value(s)`.
Gates PASSed: native addon 1.70 s, Host Typert 23.73 s, host compiler 120.87 s, Host bundle 40.51 s, Desktop bundle 9.72 s, client compiler 141.78 s, host aggregate check 195.58 s, Client bundle 57.67 s, Web build 24.15 s, client aggregate check 123.08 s.

Artifact canaries (all present, SHA256):

```
88718BD0DEE8057E959B2DBCF06A6B95267BB5277A252A1B8142906A689D2B2E  apps/web/dist/index.html
56512B1B735C845AC39273D3DC4F8109548D06AE6B4C02ADA013B9820426F981  packages/api/job-controller/lib/client.js
F04CD2104FE7B577B29BBCC7870634CB3FACE1176203CB24A03A8959C5ECD127  packages/typert/loader/lib/index.js
041A2682ED77A7025CEB9BF659B80DB8B788C338CD1AA644F0BCC6BC122A4091  packages/settings/settings/lib/index.js
```

Identity/fingerprint bundle: `sha.txt`; `.dsh-build/client-build-environment.json` present (254 B). P-03's `verify-dsh-build.mjs` independently re-read the 371-artifact client build record and printed `DSH preflight: PASS (0.2.2-rc.5 @ 9c2670d3bc, 371 verified client artifacts)`.

### Clean sdk-minimal boot

`--from-default-profile sdk-minimal --dump-config` exited 0 and printed the composed `@deepseek-ai/dsh-sdk-minimal` tree; the fresh profile `p09-clean` was created under isolated `DSH_HOME=C:\Users\Dmitry\AppData\Local\Temp\dsh-022-p09-clean-home` (profile files: `cordis.yml`, `cordis.patch.yml`, `package.json`, `pnpm-workspace.yaml`). The boot itself (`--profile p09-clean`, stdin = NUL) exited **0** in 9.4 s with empty stdout/stderr — the sdk-minimal JSON-RPC app sees stdin EOF immediately after the profile mounts. This proves launcher composition + mount path on the exact checkout, not a session-serving smoke (see limitations).

## 4. Discrepancies / notes for the Lead

1. **Board text vs plan on pnpm:** `task-2` description says "Frozen install with pnpm 12.4.2"; plan §7 P-09 and DECISIONS L-03 say **pnpm 11.28.5** (DSH's own `packageManager`). Executed per plan with 11.28.5. The board description is stale; no functional impact, but the evidence must be read against the plan.
2. **Gate count:** the migration ledger reports `9/9 gates` for 0.2.1-rc.5; the 0.2.2-rc.5 `scripts/build.ts` runs **10 gates** (adds `Host Typert` among others). Result recorded as `10 passed, 0 failed, 0 skipped` — the "documented equivalent" the task allows, not a regression.
3. **Evidence path:** plan P-09 text names `.work/analysis/2026-11-19/evidence/p09-dsh-build/`; L-01 (and the board task) names the campaign evidence root used here. Followed L-01.
4. Build was ~4 min slower than the 0.2.1 ledger (465.8 s vs 184.86 s) with a cold build cache and 10 gates; not a failure signal.

## 5. Boundaries — what was NOT verified

- Full DSH test suite / `check` on the checkout — **not run** (not in P-09 scope; P-15 owns the MyWork full gate).
- sdk-minimal serving an actual JSON-RPC session — **not exercised** (stdin=NUL boot only).
- Mount of MyWork bundles into this checkout — **not done** (P-17/P-19 staging scope).
- `verify-dsh-compatibility.mjs` against this checkout — **not run** (P-10 / `task-8`, blocked by P-03 + P-09; P-03 script was still being written at this time).
- No GitHub network fetch, no push/merge/release, no local commits in the checkout; live DSH profile untouched.

## 6. Status

**`READY_FOR_REVIEW`** — checkout at exact `9c2670d3bce5275e0d1610272958121af87787bb`, clean tree, frozen install exit 0, full build exit 0 (10/10 gates, 371 client artifacts, all four canaries fingerprinted), clean isolated sdk-minimal boot exit 0, P-03 preflight PASS. Acceptance is the owner's.
