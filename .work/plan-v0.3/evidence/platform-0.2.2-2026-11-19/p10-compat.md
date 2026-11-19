# p10 — P-10: compatibility verdict matrix on the exact 0.2.2 checkout

**Slice:** E1 (M1 runtime-conformance), plan task P-10. **Owner:** m0-gates (reassigned by Lead from runtime-checkout).
**Base:** repo `H:\Repo\DSH-MyWork`, branch `stage5/board-surface`, **HEAD `de568f2`** — campaign M0 + P-12 work is committed
as `838ee9e`/`de568f2`; this slice ran on that tree with no source edits. **Date:** 2026-11-19.
**Status:** `READY_FOR_REVIEW`.

**Environment (L-03):** pinned Node v24.22.1
(`C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe`) first in `PATH`;
`npm_execpath` = pnpm 12.4.2 `pnpm.mjs`; `TEMP`/`TMP` = `C:\Users\Dmitry\AppData\Local\Temp`.

---

## 1. Dependency gate

| Dependency | Verified |
|---|---|
| task-4 P-03 (own slice) | gate script committed in `838ee9e` (`scripts/verify-dsh-compatibility.mjs`, 86 changed lines) |
| task-2 P-09 (exact checkout) | `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5`, `git rev-parse HEAD` = `9c2670d3bce5275e0d1610272958121af87787bb`, tree clean, full build present (canaries verified earlier in `p03-build.log`) |

## 2. Gate run

```
node scripts/verify-dsh-compatibility.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5
```

| Exit | Output (24 lines, full log `p10-compat.log`) |
|---|---|
| **0** | `DSH compatibility: PASS (0.2.2-rc.5 @ 9c2670d3bc; 22 real admission verdicts across controller/web)` |

## 3. Verdict matrix — 2 bundles × 11 versions = 22 verdicts

Source of every row: the gate's own output (`p10-compat.log`), which calls the **real** admission code imported from the
checkout (§4). Version classes are the constants in `scripts/dsh-target.mjs`.

| DSH runtime version | class | controller verdict | web verdict |
|---|---|---|---|
| `0.2.2-rc.5` | **accepted-tested** (repository evidence) | accepted | accepted |
| `0.2.0-rc.2` | refused (historical live/launcher line) | refused | refused |
| `0.2.1-rc.4` | refused | refused | refused |
| **`0.2.1-rc.5`** | refused (**old exact MyWork pin — negative control**) | refused | refused |
| `0.2.1` | refused | refused | refused |
| `0.2.2-alpha.2` | refused | refused | refused |
| `0.2.2-rc.1` | refused | refused | refused |
| **`0.3.0`** | refused (next minor line) | refused | refused |
| `0.2.2-rc.6` | **accepted-untested** — policy, not evidence | accepted (policy) | accepted (policy) |
| `0.2.3-rc.1` | **accepted-untested** — policy, not evidence | accepted (policy) | accepted (policy) |
| `0.2.3` | **accepted-untested** — policy, not evidence | accepted (policy) | accepted (policy) |

Reading of the matrix: the 7 refused rows are the falsifiable negative controls (`RUNTIME_REFUSED`), with `0.2.1-rc.5`
kept on purpose so the retired exact pin cannot silently pass again. The 3 accepted-untested rows are exactly what the
declared `^0.2.2-rc.5` range admits (prerelease participation via `includePrerelease: true`); they are **policy statements,
not repository evidence** — R-2 requires a re-run of this gate on any of them before it can be claimed. Both bundles
produce identical verdict classes, as expected from one shared declaration shape (`engines.dsh`).

## 4. Proof that the real admission implementation is used (no self-referential constants)

The gate asserts HEAD `== TARGET_COMMIT` and app-boot version `== TARGET_VERSION` **before** importing anything; then it
imports the checkout module by absolute path. Independent probe (`p10-admission-proof.mjs`, log `p10-admission-proof.log`):

| Fact | Value |
|---|---|
| imported URL | `file:///C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5/packages/boot/app-boot/src/plugin-compatibility.ts` |
| imported module SHA-256 | `3aaddccc788734dbcea920f078ae7f8209f57b3330e8431d2f4a5936cf65558f` |
| `getDshRuntimeVersion()` | `0.2.2-rc.5` (matches the checkout's app-boot manifest) |
| controller manifest vs `0.2.2-rc.5` | accepted |
| controller manifest vs `0.2.1-rc.5` | `REFUSED {"engines.dsh":"^0.2.2-rc.5"}` |
| controller manifest vs `0.2.3` | accepted (policy) |

No self-referential implementation exists in this repository: `git grep -n evaluatePluginCompatibility` returns only
historical docs/plans, the gate's call sites (`scripts/verify-dsh-compatibility.mjs:39,55,64,75`) and the wiring
assertion (`tests/dsh-gates-wiring.test.mjs:136-137`) — there is **no local copy** of the admission function to drift.
The checkout is the only source of verdict logic, exactly as required by plan §6B/P-10.

## 5. Mutation controls (manifest → exact old pin ⇒ refused; restore)

| # | Mutation | Expected | Observed |
|---|---|---|---|
| M-1 | `packages/controller/package.json`: `engines.dsh` `^0.2.2-rc.5` → **`0.2.1-rc.5`** (exact old pin) | gate red | `AssertionError: controller: engines.dsh must be ^0.2.2-rc.5 (D-02); subscribe the gate to the declared range` — exit **1** (`p10-mutation-controller-oldpin.log`); restored, gate exit **0** |
| M-2 | same mutation in `packages/web/package.json` | gate red | `AssertionError: web: engines.dsh must be ^0.2.2-rc.5 (D-02)` — exit **1** (`p10-mutation-web-oldpin.log`); restored, gate exit **0** |
| M-3 (admission-level, both bundles) | in-memory manifest copy with the old exact pin evaluated by the **checkout** code (`p10-oldpin-proof.mjs`) | refused on target | controller/web: old pin vs runtime `0.2.2-rc.5` → `REFUSED {"engines.dsh":"0.2.1-rc.5"}`; vs its own historical runtime `0.2.1-rc.5` → accepted (so the refusal is the version mismatch, not a broken call); exit **0** (`p10-oldpin-proof.log`) |

Restores verified by re-running the gate (green, 22 verdicts) and by `git diff` (no manifest delta left behind), not by
inspection only. Manifests were backed up to `.tmp/p10-mutation-backup/` before the mutation.

## 6. Boundaries / honest limitations

- Write scope respected: evidence only (`p10-compat.md` + logs). The P-03 gate script was **not** edited in this slice; no
  defect in it was found (no discrepancy vs the expected matrix — nothing to report to Lead).
- The accepted-untested class is a **policy** statement by construction; this gate proves the declared range admits those
  versions, not that MyWork works on them.
- Gate was run on the committed M1 tree; no build/install was executed in this slice (Lead asked to keep the workspace
  quiet before P-15).
- No commits/push, live profile untouched, no secrets in logs.

## 7. Status

`READY_FOR_REVIEW`.
