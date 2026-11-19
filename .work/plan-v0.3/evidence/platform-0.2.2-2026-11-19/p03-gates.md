# p03 — P-03: rewrite + wire DSH verify gates

**Slice:** E0 (M0 target-gates), plan task P-03. **Owner:** m0-gates. **Base:** repo `H:\Repo\DSH-MyWork`,
branch `stage5/board-surface`, HEAD `e990018` (working tree: campaign files uncommitted, **no commits/push** — L-02).
**Date:** 2026-11-19. **Status:** `READY_FOR_REVIEW` — both interim halves closed: CI wiring green after P-04 (`p04-ci.md`), `verify-dsh-build` PASS after P-09 build (`p03-build.log`).

**Environment (L-03):** pinned Node `C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe`
= v24.22.1 for every run; system Node 26.13.0 not used.

---

## 1. Dependency gate

| Dependency | Board | Verified by artifact |
|---|---|---|
| task-1 P-01 (`scripts/dsh-target.mjs`) | completed by Lead | file exists, 80 lines, exports `TARGET_VERSION='0.2.2-rc.5'`, `TARGET_COMMIT='9c2670d3…'`, `SUPPORTED_RANGE`, `TESTED_VERSIONS`, `RUNTIME_REFUSED` (7), `ADMITTED_UNTESTED` (3), `NODE_VERSION`, `CLI_PIN`; `tests/dsh-target.test.mjs` present |
| P-02 manifests (m0-target, not required to write P-03) | landed while this slice ran | observed at run time: `packages/{controller,web}/package.json` `engines.dsh = ^0.2.2-rc.5` (the compat gate asserts this) |

## 2. What was done

| File | Change |
|---|---|
| `scripts/verify-dsh-build.mjs` | rewritten on constants: `TARGET_COMMIT` / `TARGET_VERSION` / `TARGET_TAG` imported from `./dsh-target.mjs`; mandatory `--dsh-checkout PATH`; HEAD SHA == TARGET_COMMIT, clean tree, repo version **and** `packages/boot/app-boot/package.json` version == TARGET_VERSION; installed-lock equality; 4 build-artifact canaries; real `readClientBuildRecord` import. No hardcoded SHA/version. |
| `scripts/verify-dsh-compatibility.mjs` | rewritten on constants + **real admission code**: mandatory `--dsh-checkout PATH`; HEAD == TARGET_COMMIT and app-boot version == TARGET_VERSION; imports `evaluatePluginCompatibility` + `getDshRuntimeVersion` from `<checkout>/packages/boot/app-boot/src/plugin-compatibility.ts`; asserts `getDshRuntimeVersion()===TARGET_VERSION`; verdict matrix per bundle: accepted-tested (`TESTED_VERSIONS`), refused (`RUNTIME_REFUSED`, incl. old exact pin `0.2.1-rc.5` as falsifiable negative control), accepted-untested (`ADMITTED_UNTESTED`, labeled policy-not-evidence); refusal must name the declared range `{ 'engines.dsh': SUPPORTED_RANGE }`. |
| `scripts/verify-profile.mjs` (F-05 only, existing logic untouched) | `INACTIVE_MARKERS` += `'skipping profile bundle'` (the 0.2.2 admission silent-skip class); new `REQUIRED_ACTIVE_ROWS = ['mywork-controller','mywork-web']` + `expectRowActive()` asserts from `--dump-config` output that the row itself is not `disabled: true` (row-level field indent only; `disabled` inside the plugin `config` mapping stays the plugin's business, same rule as `scripts/lib/profile-permission.mjs`); called after the existing composed-config assertions. |
| `package.json` (root scripts only — sole owner) | `verify:dsh-target`, `verify:dsh-build`, `verify:dsh-compat`, `verify:dsh`. The source-tree gates take `--dsh-checkout` explicitly (`npm run verify:dsh-build -- --dsh-checkout PATH`); `verify:dsh` is the source-free aggregate (`node --test tests/dsh-target.test.mjs tests/dsh-gates-wiring.test.mjs`), because npm appends extra args only to the last `&&` segment and cannot forward one path into two gates. No key added to the canonical `check` chain (runner-canon untouched). |
| `tests/dsh-gates-wiring.test.mjs` (new) | parses root manifest + `ci.yml` as data (line parser, block-scalar bodies included, comments never count): each gate has an npm script invoking it; CI executes each gate via `node scripts/verify-…` in a run body; scripts import `./dsh-target.mjs` and carry no quoted target/retired literals (E-01); F-05 structure of `verify-profile.mjs` (4 markers, both active rows, disabled check on composed output). |

## 3. Commands, exit codes, observations

All runs: workspace `H:\Repo\DSH-MyWork`, pinned Node v24.22.1.

| Command | Exit | Observation |
|---|---|---|
| `node --check scripts/verify-dsh-build.mjs` / `-compatibility.mjs` / `verify-profile.mjs` / `tests/dsh-gates-wiring.test.mjs` | 0 | syntax of every changed file |
| `node --test tests/dsh-gates-wiring.test.mjs` | **1 (interim)** | 4 tests: 3 pass, 1 fail — **only** `P-03 CI executes each gate` because P-04 has not landed the steps yet (E-02 interim red, accepted by task note "green after P-04") |
| `node scripts/verify-dsh-build.mjs` (no args) | 1 | `AssertionError: usage: … --dsh-checkout PATH` — mandatory explicit target |
| `node scripts/verify-dsh-compatibility.mjs` (no args) | 1 | usage assertion, explicit source target required |
| `node scripts/verify-dsh-build.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.1-rc.5` | **1** | `--dsh-checkout is not the dsh-v0.2.2-rc.5 commit (9c2670d3…)` + actual `b830ec950…` — the previously green 0.2.1 checkout is now a refused negative control (teeth: old target cannot silently pass) |
| `node scripts/verify-dsh-compatibility.mjs --dsh-checkout …\dsh-0.2.1-rc.5` | **1** | same SHA assertion — refused negative control |
| `node scripts/verify-dsh-compatibility.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` | **0** | `DSH compatibility: PASS (0.2.2-rc.5 @ 9c2670d3bc; 22 real admission verdicts across controller/web)` — 2 bundles × (1 accepted-tested + 7 refused + 3 accepted-untested); full log: `p03-compat.log` |
| `node scripts/verify-dsh-build.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` | 1 (interim, P-09 build running) | `missing build artifact: apps/web/dist/index.html` |
| `node scripts/verify-dsh-build.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` (**re-run after P-09 full build completed**) | **0** | `DSH preflight: PASS (0.2.2-rc.5 @ 9c2670d3bc, 371 verified client artifacts)` — SHA, clean tree, repo+app-boot version, lock equality, 4 canaries, real client build record. Full log: `p03-build.log` |
| `node scripts/verify-dsh-compatibility.mjs --dsh-checkout …\dsh-0.2.2-rc.5` (**re-run after P-09 build**) | **0** | same 22 verdicts, `p03-compat.log` refreshed |
| `node --test tests/runner-canon.test.mjs` | 0 | 4/4 — root scripts still canonical, no bare pnpm |
| `node --test tests/workspace-check.test.mjs` | 0 | 5/5 — root manifest changes do not disturb the workspace runner |

## 4. Mutation / negative controls (teeth, not description)

| # | Mutation | Expected | Observed |
|---|---|---|---|
| M-1 | delete `"verify:dsh-build"` from root `package.json` | wiring test red | `✖ P-03 each DSH verify gate has a root npm script…` — exit 1; restored from `.tmp/p03-mutation-backup/package.json`; re-run returns to the same interim state; `git diff` shows only the 4 intended script lines (`+5/−1`) |
| M-2 | remove `'skipping profile bundle'` from `INACTIVE_MARKERS` | F-05 test red | `✖ P-03/F-05 …` / `INACTIVE_MARKERS lost "skipping profile bundle" (F-05)` — exit 1; restored from backup; marker/structure re-verified (`:65`, `:76`, `:199`, `:318`) |
| M-3 | run both gates against the retired `0.2.1-rc.5` checkout | FAIL | exit 1 each, SHA assertion (the old gate PASSed exactly this shape) |

## 5. Evidence / boundaries

- Compat full log: `p03-compat.log` (23 lines, 22 verdicts + summary), produced by the pinned Node run above.
- `verify-profile` F-05 change is proven **structurally** here (source-level enforcement test + M-2). A real end-to-end `verify-profile` run is not possible on this machine yet: the only local `dsh` CLI is `0.2.0-rc.2` (`~/.dsh/bin/dsh.cmd --version` → `0.2.0-rc.2`), which admits neither the retired pin nor `^0.2.2-rc.5`, so the isolated profile cannot mount without the target CLI. The intended green proof is CI gate P (CLI `0.2.2-rc.5`, P-04) and/or P-18 staging — **not claimed here**.
- The compat gate against the real checkout passes **without** P-09's install build being complete because it needs only source + the checkout's `semver` dependency (present after P-09 frozen install); the build gate deliberately needs the full build (`node_modules` + artifacts + client build record).
- Write scopes respected: only `scripts/verify-dsh-build.mjs`, `scripts/verify-dsh-compatibility.mjs`, `scripts/verify-profile.mjs`, `package.json` (scripts), `tests/dsh-gates-wiring.test.mjs`. Not touched: `ci.yml` (own P-04), manфајesty (P-02), `tests/plan-citations-gate.test.mjs` (P-05), `tests/peer-gate.test.mjs` (P-02), P-01 files.
- No commits, no push, live profile not touched, no processes killed, no secrets in logs.

## 6. Status

`READY_FOR_REVIEW`. Both interim items are now closed:

- **(a) wiring-test CI assertion red until P-04** — P-04 landed in this session (same owner, `p04-ci.md`); after it `node --test tests/dsh-gates-wiring.test.mjs` is **4/4 pass, exit 0**, and the CI-step mutation is recorded there (removing the step makes both the wiring test and `tests/ci-pins.test.mjs` red).
- **(b) `verify-dsh-build` PASS blocked on P-09 build** — re-run after the P-09 full build completed: **exit 0**, `DSH preflight: PASS (0.2.2-rc.5 @ 9c2670d3bc, 371 verified client artifacts)` (`p03-build.log`); compat re-run also exit 0. Both gates now PASS on `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5`.

Remaining honest limitation (unchanged): a real `verify-profile` end-to-end run is not possible locally (local `dsh` CLI = `0.2.0-rc.2`, which admits neither the retired pin nor `^0.2.2-rc.5`); F-05 is proven structurally + by mutation, green run belongs to CI gate P / P-18 staging.
