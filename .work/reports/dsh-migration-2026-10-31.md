# DSH 0.2.1-rc.5 migration execution ledger

Updated 2026-11-02. **Preparation only; no cutover**, per the user's explicit decision. After adding an OpenCode Go subscription, the user authorized a bounded check on DeepSeek V4.1 Flash max. That single attempt stopped at its budget guard; do not reset its counters, switch the working launcher, or treat staging as accepted production configuration.

Baseline: MyWork `5771de3`, branch `stage5/board-surface`; untracked `.claude/` belongs to the user. Old DSH `639ed015397290b3745d163aafe02ffee4aa3f84` and its pre-existing local changes are preserved.

## Prepared

- [x] Separate source checkout: `C:/Reposit/deepseek-harness/dsh-0.2.1-rc.5`, exact SHA `b830ec950faba0a46dda564be3e2d854afed94f1`.
- [x] Frozen install, complete DSH build: 9/9 gates, 184.86 s. Clean sdk-minimal boot exits 0.
- [x] MyWork adopts an existing session through `inspect` / `resolveAgent`, never the Host's create method. Preserves exact ID, initial/replayed preset, immutable workspace and effective cwd; rechecks scope and cancellation after activation. Existing public ports/refusal codes remain.
- [x] Actual target Host across two process starts: cold adoption of a nonblank durable session and repeated resume retain the same ID, zero create calls, no model prompt. This is API proof, not a complete worker canary.
- [x] Cordis dev dependencies 4.0.5; TypeScript 6.0.3; exact top-level `engines.dsh` and matching DSH peer `0.2.1-rc.5` in both bundles; removed ignored nested declaration. CI pins the target and tests Node 22.19.0 / 24.22.1; citation baseline updated, historical evidence retained.
- [x] Fresh final packed controller/web installed with the real new CLI into a clean sdk-minimal profile. Both composed rows activate; controller mounts, reconciles SQLite and stops cleanly. `verify-profile.mjs`: PASS, live profile fingerprints unchanged.
- [x] Plugin versions installed in isolated staging; composition has no unresolved required rows/bundles. Retired schedule bundle removed in favour of built-in Web Schedule; renamed web-all rows migrated.
- [x] Separate preparation CLI and staging launcher, never the old overlay-restoring guard. Read-only preflight checks exact SHA, clean source, installed lock, canaries and the target's own digest of 327 client artifacts. Wrong revision, corrupted record, missing canary and working DSH_HOME refusals checked; artifacts restored and valid preflight passes.
- [x] Final authored staging patch pauses auto-continue globally, keeps LAN pairing, disables automatic relay/tunnel/forwarder, and uses the physical Wi-Fi address `192.168.31.246`. Address reconfirmed 2026-11-02. Remote UI remains enabled.
- [x] Final direct-LAN checks: MyWork snapshot/SSE unauthenticated 401; foreign Host 403; foreign Origin 403. Staging stopped after checks.
- [x] External preliminary backup and restore drill with old DSH, saved old bundles and copied SQLite: controller mounts and stops; zero staged operations/open claims/stale leases. This is not the final quiescent cutover snapshot.
- [x] Final 5/5 critical working launcher/profile hashes still match the pre-migration backup. No working profile switch.

## Verification

| Check | Node 22.19.0 | Node 24.22.1 |
|---|---|---|
| Workspace typecheck, TypeScript 6 | PASS; repeated on final source | PASS; repeated on final source |
| Workspace build | PASS; controller rebuilt after final runtime fix | PASS; final full rebuild produced identical JS artifacts to the tested bundles |
| Smoke | PASS | PASS |
| Actual target compatibility implementation | PASS, 12 verdicts | PASS, 12 verdicts |
| Full tests, mandatory real Beads | PASS 1778/1778, no failures/cancellations/skips | PASS 1778/1778, no failures/cancellations/skips |

Citation gate PASS (59 historical advisories); citation-gate regressions PASS (7 cases). Repository ledger gate PASS: 56 cards, zero mismatches. `git diff --check` PASS.

Earlier runs exposed three issues, corrected rather than counted as success: the runtime-delivery mock lacked the new API; the awaited board graph deadline used `unref()` and let Node 22 cancel pending tests; one UI manifest assertion still read nested `dsh.engines`. Focused regressions passed. Node22 before the assertion correction: 1777 pass / 1 failed, zero cancelled/skipped. Final accepted repeat: `.tmp/dsh-migration-20261031/node22-tests-accepted.log` (1778 pass). Node24 final log: `.tmp/dsh-migration-20261031/node24-tests-final.log` (1778 pass). Final Node24 full build/smoke also pass; zero built JS files differ from the fully tested bundles.

The fresh whole-branch review identified initial-header preset, scope changes during activation, required service methods, cancellation after the final inspection and CI matrix wiring. All were fixed with regressions; no known code-review finding is waived.

## Plugins and remaining acceptance

| Packages | Staging versions | Preparation evidence / remaining acceptance |
|---|---|---|
| linxin web-all / client-ui-task-board / remote-web-ui | 0.4.12 / 0.4.12 / 0.4.12 | Installed, composed, GUI mounts; full routes/tools/DnD/keyboard and remote pairing acceptance pending |
| Context / auto-continue | 0.78.2 / 0.17.1 | Installed, composed; global pause verified in generated config and plugin implementation; continuation scenarios pending |
| dsh-plugin / dshmarket / misakanet | 2.2.5 / 1.73.6 / 2.50.1 | Installed; command/catalog/network functions pending |
| LAN / Catppuccin | 0.8.53 / 0.6.5 | Installed, LAN rejection checks pass; complete paired-client/theme acceptance pending |
| npm dsh-opencode-go-usage | 1.4.1 | Replaces the different GitHub project 0.4.0; old patch removed only in staging; widget mounted; quotas/settings/command/gateway/session-header acceptance pending |
| dsh-locale-ru / dsh-opencode-session | 0.1.1 / 0.1.1 | Exact pins; session-header functional acceptance pending |
| local dsh-rus / dsh-locale-ru-plugins | 0.1.0 / 0.1.0, isolated source copies | Both rebuild; target dictionary drift audit FAIL, 64 problem records; not accepted as current target localization |

Staging GUI previously showed Russian shell/MyWork text and connected/degraded-no-graph state. Some third-party panels still contain English/Chinese strings. Local plugins are linked to copies under the external migration directory, so rebuilding them cannot change the working profile. Their catalog/corpus still describes the historical target; do not relabel it as verified rc.5 coverage.

`pnpm peers check` reports missing host-provided DSH/Cordis/React modules in the plugin-only profile. No second runtime copy was installed and no version exemption added. Real bundle mount passed; full browser integration is still required.

Remote UI's posture probe logs a CRITICAL open-fence warning despite the direct MyWork 401/403 checks. Its probe targets legacy `POST /api/session.list` on loopback with a LAN Host header. Reproduce that exact route/status and complete paired/unpaired native API checks before accepting the plugin; do not dismiss the warning or weaken checks. Firewall changes were unavailable without admin rights; no successful firewall change is claimed.

During the earlier credentialed check, a session-only toggle did not pause the global auto-continue plugin: it attempted recovery of two synthetic probe sessions and both requests returned subscription-required 403. Staging was stopped, the global `paused: true` patch added, and the copied credential ref removed.

After the user added the subscription, one bounded attempt used the production `AttemptRunPort -> DshAgentRuntime` on the real target Host, exact route `opencode-go/deepseek-v4.1-flash`, reasoning `max`, permission `workspace-write`, preset `standard`, in a separate Git worktree. The model read the fixture and created the correct `canary-result.txt`. Three committed assistant messages contain provider usage totalling **73,685 tokens**. The next request was refused because consumed tokens + measured current context + reserved output would exceed 100,000; the six-step admission ceiling and 180-second wall guard also remained in force. The run ended cancelled/error at that guard, so **the canary is not accepted as successfully completed**. No second attempt or counter reset was made.

Cold process restart then restored the same session and attempt/run handle twice with **0 creates, 0 prompts, 0 model requests and 0 checkpoint writes**, retaining the stopped-turn evidence and correct file. Actual budget bridge after cold activation reports `estimated`, 25,572 tokens and unknown cost, preserving the absence of a provider input/output split. This probe used a file-backed checkpoint seam; it does not prove the complete scheduler/claim/review/integration path or native restoration of the production SQLite checkpoint. Logs/results remain ignored scratch artifacts. Temporary canary row and copied credential ref were removed; final private assertions confirm no user credential refs, global pause, unchanged live fingerprints and stopped ports 3081/3082.

## Private recovery and staging artifacts

External root: `C:/DSH-Backups/migration-20261031-rc5`.

- `home`, `dsh-local.patch`, `critical-hashes.json`, `mywork-pack/original`: preliminary old profile/source/package preservation; original pack names are not overwritten.
- `drill-home`: old-runtime restored-data drill; `clean-home`: target clean boot.
- `staging-home`: isolated target profile, test sessions only; stopped, no user credential refs, auto-continue paused.
- `local-plugins`: isolated copies of both local Russian plugins; build logs and target drift report are alongside.
- `migration-registry.json`: original/staging package sources, versions, resolution/integrity, manifest hashes, bundle selection and settings/lock paths. Saved privately because settings and recovery data may be sensitive.
- `mywork-pack/preparation-final-20261102`: final tarballs and registry SHA256s, separate from original tarballs.
- `dsh-new-preparation.cmd`: exact-target CLI wrapper requiring an isolated DSH_HOME and refusing the working home.
- `start-staging.cmd`: explicit staging home, physical LAN address, port 3081; does not change the working launcher.

Ignored execution logs/probes: `H:/Repo/DSH-MyWork/.tmp/dsh-migration-20261031`. Private boot/browser logs can contain short-lived staging authentication URLs; never publish them. Final clean-profile evidence: `.tmp/verify-profile`.

## Rulings and next steps

1. Ruling: reuse the existing feature branch to preserve stage-5 work; isolate the DSH installation in a separate checkout. Cost if wrong: changes share branch history, separated by scoped commits and the fixed baseline.
2. Ruling: preserve the historical locale corpus and report target drift rather than marking untranslated/new keys reviewed. Cost: full localization remains a cutover blocker.
3. Ruling: keep preparation-only scope; after the user's subscription update, permit exactly one bounded model attempt and preserve its budget stop. Do not switch launcher or reset the canary budget. Cost: complete worker/usage acceptance remains open despite proven model access and native adoption.

Before any later cutover: finish dictionary/remote UI/plugin acceptance; resolve the canary's context/budget sizing before another agreed bounded acceptance run (one attempt, <=6 steps, <=100000 tokens); verify the complete worker path with production SQLite checkpoints, restart/resume, budget/events/permission checks; complete GUI/SSE/reorder/rezone/focus and paired LAN scenarios; drain historical Agent Teams mail; stop writers, take and restore-check a fresh coherent snapshot; revalidate the new installation on that snapshot. Model access now works; no keys belong in chat. Only then switch launcher, with rollback of the entire old binary/plugin/data set on failure.

B-37 operator commands, Beads latency/batch-read measurements and deterministic metadata CAS race/ADR remain subsequent slices after migration. Accepted ClaimSaga, board-validation and worker-completion refactorings are not put back in the queue. DSH Toolchain is outside scope.
