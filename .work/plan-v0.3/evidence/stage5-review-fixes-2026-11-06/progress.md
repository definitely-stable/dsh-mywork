# Execution ledger — plan: .work/plan-v0.3/25-STAGE5-REVIEW-FIXES-2026-11-06.md

Base: `26df393` on `stage5/board-surface`; tracked working tree clean at start. Untracked historical research/review evidence and `.claude/` are pre-existing and preserved.

Ruling: reuse the current feature checkout — the approved plan explicitly preserves this shared slice; no new worktree, stash/reset, or unrelated commit. No main/master implementation. Code changes are uncommitted for review.
Ruling: keep this plan and execution ledger in the existing `.work/plan-v0.3` document/evidence owners instead of introducing a second planning tree or running shell-specific workspace scripts.

Pre-flight: lease fencing and reviewer outcomes share OperationMeta/ports with delivered T08; preserve the public enum vocabulary, frozen migrations, and terminal replay. SSE server/client share invalidate/resnapshot semantics. SQL/sweep/scheduler/stop-yield changes are already delivered and receive verification, not duplicate implementations.

1. Baseline and existing fixes: baseline 102/102; current SQL/sweep/stop/scheduler regressions pass in targeted/full runs.
2. Integration fencing: implemented; targeted loss/takeover/concurrency/replay/hold boundaries green.
3. Reviewer recovery: implemented, including real AttemptRunPort pre-prompt checkpoint/floor and local startup guard; real-port RED reproduced, delta green.
4. SSE close/resnapshot: implemented; Writable high-water-mark pressure and reconnect tests green.
5. Verification and fresh review: independent final review approved, 5/5 focused checks; executor delta 220/220 and admission/policy 83/83. Full check runtime/typecheck/build/smoke pass; tests 2375/2376, one ENV failure from long TEMP Git path. Affected suite 6/6 in standard short TEMP; source hash verification 544/544 unchanged. Canonical check's recorded exit remains 1 (not claimed green); remaining doc/ledger phases checked separately. First full-check attempt interrupted after typecheck/build/smoke because review discovered the shared start boundary; it is not a release gate.
6. Documentation: current plan/map/root README and additive ADR-034 updated; final report and independent review recorded.

Ruling: extended the reviewer fix to its shared attempt-run wrapper after independent review reproduced post-bind start exceptions being rounded to failed. Persist before scope/prompt, preserve floor on restart, block local stop/status/resume only during start admission. Pre-prompt registration/checkpoint failure still admits no prompt. No schema/dependency changes.

Environment ruling: final sandbox check reached tests but loopback connect was denied with EACCES. Isolated reproduction (`http-chunked-isolation.log`) proved connect denial; the unchanged HTTP suite outside sandbox passed 12/12 (`http-loopback-verified.log`). Interrupted the sandbox run and retained its partial logs; rerunning the canonical full check outside sandbox with the same isolated TEMP/test profiles. No product changes made for the environment failure.

Final environment ruling: the outside-sandbox full run completed 2376 tests, with one failure before evidence assertions: Git for Windows rejected the long scratch `$GIT_DIR`. The same entire evidence suite passed 6/6 under standard short TEMP outside the repo; no source change or skipped assertion. Accepted that focused repair of the test environment without another 13-minute unchanged full test replay; report preserves exit 1 and exact coverage. Docs/evidence updates after the source manifest are intentional and get their own final checks. Standard short TEMP is the reproduction setting for a future one-command gate.
