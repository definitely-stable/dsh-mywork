# p04 — P-04: CI alignment (CLI pin 0.2.2-rc.5, verify steps, Node-22 negative control)

**Slice:** E0 (M0 target-gates), plan task P-04. **Owner:** m0-gates (sole owner of `ci.yml`, L-05). **Base:** repo
`H:\Repo\DSH-MyWork`, branch `stage5/board-surface`, HEAD `e990018` (campaign files uncommitted; **no commits/push**, L-02).
**Date:** 2026-11-19. **Status:** `READY_FOR_REVIEW`.

**Environment (L-03):** every command under pinned Node v24.22.1
(`C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe`); system Node 26.13.0 not used.

---

## 1. Dependency gate

| Dependency | Board | Verified |
|---|---|---|
| task-4 P-03 (own previous slice) | completed | `scripts/verify-dsh-*.mjs` rewritten on `scripts/dsh-target.mjs`; wiring test present; Lead accepted as READY_FOR_REVIEW |
| task-1 P-01 (`scripts/dsh-target.mjs`) | completed | `CLI_PIN`, `TARGET_VERSION`, `NODE_VERSION`, `DEFAULT_DSH_CHECKOUT` available |

## 2. What was done

### `.github/workflows/ci.yml` (sole owner)

1. **Header policy block added** (DSH target policy, campaign 29 D-02/E-01): target declared once in
   `scripts/dsh-target.mjs`; CI installs the EXACT `CLI_PIN`; both bundles declare the RANGE; the source-tree gates are
   LOCAL/STAGING only because a bare runner has no source checkout — limitation stated explicitly in the YAML comment
   (P-04 requirement).
2. **CLI pin**: `npm install -g @deepseek-ai/dsh@0.2.1-rc.5` → `@deepseek-ai/dsh@0.2.2-rc.5` (only DSH CLI pin in the file).
3. **New step “DSH CLI matches the pinned target (scripts/dsh-target.mjs)”** (gate P, after `dsh --version`): reads
   `TARGET_VERSION` from the module at run time, parses the version out of the installed `dsh --version` output, and
   `throw`s on mismatch — the pin and the single source cannot disagree silently.
4. **New step “Verify the DSH source target (local/staging only, needs DSH_CHECKOUT)”** (gate P, after the isolated-home
   mount): runs `node scripts/verify-dsh-build.mjs --dsh-checkout "$env:DSH_CHECKOUT"` and
   `node scripts/verify-dsh-compatibility.mjs …` when repository variable `vars.DSH_CHECKOUT` is set (P-09/P-10); fails
   loudly if the variable points at a missing path. Both script invocations are visible as an executed `run:` body.
5. **Node-22 negative control kept exactly**: `node22-refusal` job untouched (name, `22.19.0`, `check-runtime` refusal
   assertions on SQLite version/WAL-safety/Node-line reason). D-06/P-08 — later re-proven by task-10.
6. Acceptance Node matrix untouched: `build-test`, `beads-backend`, `profile` all `node-version: '24.22.1'`.

### `tests/ci-pins.test.mjs` (new)

Parses `ci.yml` as text (no YAML dependency in the repo); 6 tests: exact CLI pin + no stale pin; a run step compares the
installed CLI with `scripts/dsh-target.mjs` and fails (not warns); both source-tree gates appear in executed run bodies +
conditional/local-staging documented; `node22-refusal` alive with its Node line and all three refusal assertions; every
acceptance job on `24.22.1` and no other Node version claimed/refused; basic structure intact (no tabs, four jobs,
`windows-latest`, `needs: build-test` split R-21).

## 3. Commands, exit codes, observations

| Command | Exit | Observation |
|---|---|---|
| `node --check tests/ci-pins.test.mjs` | 0 | syntax |
| `node --test tests/ci-pins.test.mjs` | **0** | 6/6 pass |
| `node --test tests/dsh-gates-wiring.test.mjs` | **0** | **4/4 pass** — the interim CI-half red from P-03 is closed |
| `node --test tests/peer-gate.test.mjs` | 0 | 4/4 — CI node pins and manifests still agree |
| `node --test tests/runner-canon.test.mjs` | 0 | 4/4 — workflow run-step canon unaffected by new steps |
| `node --test tests/dsh-target.test.mjs` | 1 (expected) | 3/4: only the P-06 README assertion is red (P-06 owned by m0-target, not this slice); the P-04 CI-pin assertion is green |
| real YAML parse of `ci.yml` (`yaml@2.9.0` from the P-09 checkout's pnpm store, `parseDocument({uniqueKeys:true})`) | 0 | `YAML OK; jobs: build-test,node22-refusal,beads-backend,profile`; `cli pins: ["0.2.2-rc.5"]`; profile steps include `Install the DSH CLI`, `DSH CLI matches the pinned target`, `Verify the DSH source target (local/staging only, needs DSH_CHECKOUT)` |
| `node scripts/verify-dsh-build.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` | **0** | after P-09 build completed: `DSH preflight: PASS (0.2.2-rc.5 @ 9c2670d3bc, 371 verified client artifacts)` — `p03-build.log` (closes P-03 interim item b) |
| `node scripts/verify-dsh-compatibility.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` | **0** | 22 real admission verdicts, `p03-compat.log` |

## 4. Mutation / negative controls

| # | Mutation | Expected | Observed |
|---|---|---|---|
| M-1 | delete the whole `node22-refusal` job from `ci.yml` | negative-control tests red | `✖ P-04 the Node-22 refusal negative control is alive and still refuses` (`ci.yml has no node22-refusal job`), `✖ P-04 split gates structure` — ci-pins exit 1; `peer-gate` `✖ every production CI job runs the pin…` exit 1. Restored from `.tmp/p04-mutation-backup/ci.yml`; both files green again (ci-pins 6/6, peer-gate 4/4) |
| M-2 | delete the source-tree verify step block from `ci.yml` | wiring + ci-pins red | `✖ P-03 CI executes each DSH verify gate in a run step` (wiring exit 1), `✖ P-04 both DSH source-tree verify gates have CI steps` (ci-pins exit 1). Restored; combined `node --test tests/dsh-gates-wiring.test.mjs tests/ci-pins.test.mjs` → 10/10 pass, exit 0 |
| M-3 | (P-03 record) run gates against retired `0.2.1-rc.5` checkout | FAIL | exit 1 each, SHA assertion |

Backups: `.tmp/p04-mutation-backup/ci.yml` (scratch, gitignored). Restore verified by re-running the tests, not by inspection only.

## 5. Boundaries / honest limitations

- Touched only `ci.yml` and new `tests/ci-pins.test.mjs`. Not touched: `README.md` (P-06), `tests/peer-gate.test.mjs`
  (P-02 zone, verified only), manifests/scripts (other owners), `tests/plan-citations-gate.test.mjs` (P-05).
- **The workflow itself was not executed on a GitHub runner** in this slice (no CI dispatch from here). What is proven:
  the file parses as YAML with unique keys, the pin/step/job assertions pass, and the referenced scripts pass locally on
  the pinned Node. The run-time behaviour of the new steps on `windows-latest` is claimed by construction — it is not a
  substitute for the first real CI run, which remains owner-visible evidence.
- The source-tree gate step is conditional by design (`vars.DSH_CHECKOUT`); it is documented as local/staging only in the
  workflow. CI's reproducible half of the target claim is the exact CLI pin + pin-check + gate P mount.
- No commits/push; live profile untouched; no secrets in this report.

## 6. Status

`READY_FOR_REVIEW`. Negative controls (Node-22 refusal) preserved and re-proven red-on-removal; P-08 (task-10) will
re-verify the negative control as its own slice.
> **V-M0 NIT-коррекция (append-only, 2026-11-19):** реальный YAML-parse (`yaml@2.9.0`) — **single-run, log not preserved** в evidence-каталоге; команда воспроизводима независимо (V-M0 §3.5).
