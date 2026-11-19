# p08 — P-08: Node-22 refusal stays a negative control (no Node-22 support claim)

**Slice:** E0 (M0 target-gates), plan task P-08 (D-06). **Owner:** m0-gates. **Base:** repo `H:\Repo\DSH-MyWork`,
branch `stage5/board-surface`, HEAD `e990018` (campaign files uncommitted; **no commits/push** — L-02).
**Date:** 2026-11-19. **Status:** `READY_FOR_REVIEW`.

**Environment (L-03):** commands under pinned Node v24.22.1
(`C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe`).

---

## 1. Dependency gate

| Dependency | Board | Verified |
|---|---|---|
| task-3 P-02 (manifests; owns `tests/peer-gate.test.mjs`) | completed by m0-target | peer-gate asserts the current manifests and the Node pin; 4/4 green |
| task-6 P-04 (own slice; sole `ci.yml` owner) | completed | `node22-refusal` job preserved there; this slice only annotates it |

## 2. What was done (annotations only — the negative-control job's behaviour is unchanged)

| File | Change |
|---|---|
| `.github/workflows/ci.yml` | Header gate roster: third bullet “`node22-refusal`: NEGATIVE CONTROL, not Node 22 support (D-06/P-08) — passes only while `check-runtime` refuses the Node 22 line; nothing is installed or built there, no Node 22 compatibility claimed”. Job comment: explicit “This job is a NEGATIVE CONTROL, not a Node 22 support claim (D-06/P-08) … turning it green by weakening `check-runtime` would mean re-deciding the Node policy explicitly.” **No functional line of the job changed** (verified by `git diff`: the job hunk contains comment lines only). |
| `scripts/check-runtime.mjs` | Header comment: names the `node22-refusal` job as the negative control that proves the refusal on the real unsafe runtime, “not Node 22 support”. No code/behaviour change. |
| — | **Deliberately NOT done:** no test of the form “CI has no node < 24.9” (would conflict with the negative-control job, plan P-08 note); `tests/peer-gate.test.mjs` not edited (P-02 zone, verified only); `README.md` not edited (P-06 zone; the CI comment is the place that fits). |

## 3. Commands, exit codes, observations

| Command | Exit | Observation |
|---|---|---|
| `node --test tests/peer-gate.test.mjs` | **0** | 4/4 pass. The refusal assertions are alive at `tests/peer-gate.test.mjs:61-62`: `assert.ok(jobs.has('node22-refusal'), 'ci.yml has no node22-refusal job')` and `assert.deepEqual(nodeVersions(jobs.get('node22-refusal')), [REFUSED_NODE])` (`REFUSED_NODE='22.19.0'`, `:14`). Task said “:60-61”; P-02's edits shifted them by one line — same assertions, still green. |
| `node --test tests/ci-pins.test.mjs` | **0** | 6/6 pass; its negative-control test asserts the job name, `node-version: '22.19.0'`, `node scripts/check-runtime.mjs`, and all three refusal assertions (`SQLite 3.50.4`, `sqliteWalResetSafe=false`, Node-line reason). |
| `node --test tests/peer-gate.test.mjs tests/ci-pins.test.mjs` (after restore) | **0** | 10/10 pass |
| `node .tmp/p08-probe.mjs` — pure-policy unit proof on the pinned runtime | **0** | `runtimeVerdict({node:'22.19.0', sqliteVersion:'3.50.4'})` → `accepted:false`, `sqliteWalResetSafe:false`, reasons include `Node 22.19.0 is not on the supported production line (Node 24, pinned 24.22.1)`; `runtimeVerdict({node:'24.22.1', sqliteVersion:'3.51.3'})` → `accepted:true, pinned:true`. Log: `p08-probe.log`. |
| `node scripts/check-runtime.mjs` under pinned Node 24.22.1 | **0** | `node 24.22.1, pinned:true, accepted:true, sqliteVersion 3.53.4, sqliteWalResetSafe:true`, `check-runtime: PASS`. Log: `p08-check-runtime-pinned.log`. |
| real YAML parse of `ci.yml` after annotations (`yaml@2.9.0`, `uniqueKeys:true`) | 0 | `YAML OK; jobs: build-test,node22-refusal,beads-backend,profile` — annotation did not break the workflow |
| `git grep "no node < 24.9\|no node below" -- tests scripts` | 1 (no matches) | the forbidden “environment is clean” test was **not** added (empty output) |

## 4. Mutation control (the point of P-08: the job must be load-bearing)

| # | Mutation | Expected | Observed |
|---|---|---|---|
| M-1 | delete the whole `node22-refusal` job block from `ci.yml` (2160 chars) | `peer-gate` red | `✖ every production CI job runs the pin the runtime gate enforces` — exit 1 |
| M-1b | same mutated workflow, `ci-pins` | red | `✖ P-04 the Node-22 refusal negative control is alive and still refuses` — exit 1 |
| — | restore from `.tmp/p08-mutation-backup/ci.yml` and re-run | green | 10/10 pass, exit 0; YAML parses again |

Backups live in `.tmp/p08-mutation-backup/` (gitignored scratch). Restore proven by re-running the tests, not by inspection.

## 5. Honest limitations

- **A Node 22.19.0 runtime is not available on this machine** (pinned Node is 24.22.1; the system node is 26.13.0 — also refused by policy). The claim “the job fails on the real unsafe runtime as designed” therefore rests on: the job body’s own assertions (unchanged, CI-only execution), `tests/peer-gate.test.mjs:61-62` presence check, `tests/ci-pins.test.mjs` body assertions, and the pure-policy unit proof that `runtimeVerdict(22.19.0 / 3.50.4)` is refused. It is **not** a local execution of the job on Node 22 — the real run stays the first GitHub Actions dispatch (owner-visible).
- No Node-22 support is claimed anywhere: manifests keep `engines.node: ^24.22.1`, CI acceptance jobs stay on `24.22.1`, and the annotations say so explicitly.
- No commits/push; live profile untouched; no secrets in this report. Touch scope: `ci.yml` + `scripts/check-runtime.mjs` only, as declared.

## 6. Status

`READY_FOR_REVIEW`.
