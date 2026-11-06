# Execution ledger — plan: `.work/plan-v0.3/26-STAGE5-TAILS-2026-11-06.md`

Base: `974009b` on `stage5/board-surface`; tracked working tree clean at start (only pre-existing untracked `.claude/` and historical evidence directories, preserved untouched).

## Rulings

- **Slice order.** Three disjoint slices run concurrently in the shared tree: A = T05-C tails (`impl-budget`), B = T09 code milestone (`impl-worktypes`), C = T10 (`impl-surface`). Shared hot files (`controller/src/index.ts`, `controller/src/app.ts`) are edited with minimal `edit` hunks and Lead-reviewed; everything else is slice-owned.
- **Build/test serialization.** Tests import built `packages/*/lib`, so every build or test batch takes `.tmp/gate.lock.mjs` (gitignored helper). Without it a sibling's build rewrites `lib/` under a running test and produces an unexplained red.
- **Environment.** Tests run with a short external `TEMP`/`TMP` (`C:\Users\Dmitry\AppData\Local\Temp`): long scratch paths break one git fixture, and a TEMP under the repo makes real-`bd` fixtures discover the repository `.beads`.
- **Acceptance order.** Implement → targeted RED/GREEN + negative controls → independent read-only reviewer subagent per slice → owner fixes → delta verifier → Lead commits the slice with its evidence. Full `pnpm run check` on the integrated tree is a separate gate; a recorded environment-only failure stays an honest exit 1, never a PASS.
- **T09 boundary.** Only the code milestone lands in this campaign: six types are declared by contract and only `code` is runnable; the other five get a typed refusal. Full T09 (non-git integrators, publish/receipt runtime, work-acceptance HumanDecision + migration) remains open and is recorded as such, not claimed.
- **No new authority.** No new queue, framework, second budget counter, second inspector or provider dependency. Migrations are additive and allocated last; existing DDL and frozen enums are not rewritten.

## Steps

1. Baseline: prior review-fix slice verified against its 544-file source manifest and committed as `974009b`; three read-only recon subagents mapped T05-C/T09/T10 gaps and existing anchors.
2. Plan 26 written; three shared tasks created with write scopes; implementers spawned (`impl-budget`, `impl-worktypes`, `impl-surface`).
3. Implementation delivered, each slice `READY_FOR_REVIEW` with its own evidence file: A monetary/doctor/retry-envelope/ledger projection; B WorkType/FinishCriteria/done gating/typed refusal; C batch facts/session links/inspector/evidence route.
4. Independent read-only reviews: A `PASS WITH FINDINGS` (1 MAJOR repricing/route drift + 4 MINOR + NITs), B `PASS WITH FINDINGS` (1 MAJOR: non-code refused only after the composed claim; + MINOR/NIT), C `FAIL` (1 BLOCKER: five fact families read per card while the report claimed batching; + MINOR/NIT). All findings fixed by the slice owner under Lead-granted scope extensions; each fix batch re-gated by the owner with mutations.
5. Delta verification: B — `FIXES VERIFIED` (independent reviewer reproduced precheck and provider mutations red, restored SHA-256) plus three NITs fixed; A — `FIXES VERIFIED` (independent probe 13/13, MC–MF/MJ mutations red, 3 MINOR test-gaps and NIT wording fixed in a final batch, `model-request` 38/38); C — `FIXES VERIFIED` (independent real-schema probe: one statement per family, semantics equal to single-task reads; mutation back-to-per-card and F3/F4/F5/F6 red; 2 MINOR honesty defects and NITs fixed, targeted 71/71).
6. Integrated gate: build, typecheck, targeted suites, full `pnpm run check` with short external TEMP, plan citations, repository ledgers; source fingerprint before/after. First gate run failed honestly on the stale `scripts/smoke.mjs` migration pin (new `model-request-pricing`): the pin was updated structurally (23 entries, new name at the allocator tail), smoke green, gate re-run **exit 0, 16.8 min, 2472/2472 tests, 0 fail/skipped, plan citations PASS (scope=full), ledgers PASS**, source fingerprint 531/531 unchanged (`gate/`). That pin fix is a Lead scope-extension made after the owner's hand-off and is recorded in the report.
7. Documentation: §1.1, plan map, root README updated from accepted evidence; per-slice commits; final report.
