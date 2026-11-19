# p03-p04 delta — V-M0 MAJOR fix: comment-only gate calls are not executed

**Slice:** E0-fix, task-23 (delta of V-M0 MAJOR finding `verification/m0-review.md` §3.1). **Owner:** m0-gates.
**Base:** repo `H:\Repo\DSH-MyWork`, branch `stage5/board-surface`, HEAD `de568f2` (campaign M0 + P-12 committed).
**Date:** 2026-11-19. **Status:** `READY_FOR_REVIEW` (delta-fix; the verdict belongs to the independent reviewer/owner).

---

## 1. Defect (as found by V-M0 §3.1)

Both CI-workflow parsers accumulated block-scalar `run: |` bodies line by line **without dropping comment lines**:

- `tests/dsh-gates-wiring.test.mjs:69-73` — `body.push(line)` for every body line; `executed` built from all bodies.
- `tests/ci-pins.test.mjs:85-93` / `:102` — same pattern.

Falsification (V-M0): replace the real `node scripts/verify-dsh-build.mjs …` / `verify-dsh-compatibility.mjs …`
lines inside the `run: |` body with `# node scripts/...` comments → both suites stayed green (10/10), i.e. a
commented-out call counted as an executed one. That contradicts the E-02 promise and both files' own docstrings
(«a comment can never satisfy it», «never about comment prose»).

## 2. Fix (minimal, tests only)

| File | Change |
|---|---|
| `tests/dsh-gates-wiring.test.mjs` | `workflowRuns()`: block-body lines whose `trim()` starts with `#` are not added to the body; a plain-scalar `run:` value starting with `#` is not pushed as a body. Docstring states the rule and cites the finding. New regression test «P-03 a commented-out gate call does not count as executed (V-M0 MAJOR regression)»: synthetic `run: |` body with only `# node scripts/verify-…` lines and a quoted `run: '# …'` scalar → neither gate script is visible; **positive control** in the same test proves a real call is still parsed. |
| `tests/ci-pins.test.mjs` | `runBodies()` parameterized (`runBodies(source)`, callers updated) and applies the same comment filter; docstring states the rule. New regression test «P-04 a commented-out call is not an executed run body (V-M0 MAJOR regression)» with the same comment-out + positive-control structure. |

No other files touched; `ci.yml` functional content untouched (proven by SHA equality below).

## 3. Commands, exit codes, observations

Pinned Node v24.22.1 for every run.

| Command | Exit | Observation |
|---|---|---|
| `node --check tests/dsh-gates-wiring.test.mjs` / `node --check tests/ci-pins.test.mjs` | 0 | syntax |
| `node --test tests/dsh-gates-wiring.test.mjs tests/ci-pins.test.mjs` (baseline, fixed) | **0** | **12/12 pass** (was 10; +2 regression tests) |
| mutation: inside real `ci.yml`, replace the two executed gate lines in the `run: |` body with `# node scripts/verify-…`; then run the same suite | **1** | **10 pass / 2 fail**: `✖ P-03 CI executes each DSH verify gate in a run step, not a comment`, `✖ P-04 both DSH source-tree verify gates have CI steps`. Log: `p03-p04-delta-vm0-comment-mutation.log` |
| restore `ci.yml` from `.tmp/task23-backup/ci.yml`; compare SHA-256 | — | pre-mutation **`1BBAFDB3F7F320A4D284A95A3D53B07B2515A912BBF9209B8766764931324784`** == restored (and equals the SHA V-M0 recorded as its pre-mutation value); `git diff -- .github/workflows/ci.yml` **empty** |
| `node --test tests/dsh-gates-wiring.test.mjs tests/ci-pins.test.mjs` (after restore) | **0** | 12/12 pass again |
| `node --test tests/dsh-target.test.mjs tests/peer-gate.test.mjs` (adjacent M0 suites, no regressions expected) | 0 | unchanged green (not affected by the helper change) |

## 4. Why this closes the finding

- The exact falsification V-M0 performed now turns the suite **red** instead of green, with two clearly named
  failing tests (not a generic parse failure).
- Comment lines are filtered at the single place where bodies are built, so every assertion that consumes
  `executed`/`runBodies()` inherits the fix: the CLI-pin check, the single-source check, both gate-wiring checks.
- The positive control keeps the parser from becoming vacuous ("drop everything" would also make the gate test
  pass for the wrong reason).
- `ci.yml` is byte-identical to its committed state (SHA equality + empty `git diff`); this was a proof mutation
  with restore, exactly as the review prescribed.

## 5. Boundaries / honest notes

- Write scope respected: only the two test files (plus this evidence); `ci.yml` only temporarily mutated for the
  falsification and restored byte-for-byte; no commit/push by this slice.
- The reviewer's other findings (MINOR §3.2/§3.3, NIT §3.4/§3.5) are outside task-23; not addressed here.
- Status vocabulary: this is an author's `READY_FOR_REVIEW`; V-M0 delta-verification decides.

## 6. Status

`READY_FOR_REVIEW`.
