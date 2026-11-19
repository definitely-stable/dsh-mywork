# ADR-031 — Hosted integration (forge / worktrees / team-run): keep MyWork worktree+lease ownership, defer the hosted mode (Tier 3)

- **Status:** Proposed (not adopted in campaign 29; owner product decision required before adoption)
- **Date:** 2026-11-20 (campaign 29, task P-31 / board task-46)
- **Deciders:** owner (product posture), Lead (architecture); author m0-gates
- **Related:** `docs/subsystems/worktrees.md`, `docs/subsystems/forge.md`, `docs/subsystems/agent-team.md` (DSH
  0.2.2-rc.5), `docs/upgrade-guide/v0.2.2-rc.1/archive-worktrees/guide.md`, plan A8 (`.work/plan-v0.3/
  29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md:197`), W1 [R] (same file `:93`), MyWork `worktree.ts` + `attempt-worktree`
  + `lease`.

## Context

MyWork owns the attempt workspace lifecycle end-to-end:

- `packages/contracts/src/worktree.ts:1-31` — one attempt runs in one git worktree cut from a pinned base SHA;
  refusals are typed (`WORKTREE_REFUSAL_CODES`, six closed situations); the port is separate from the git-speaking
  layer (`@dsh-mywork/worktree-adapter`) to respect the execution-package boundary (node:crypto-only).
- `packages/controller/src/app.ts:376-438` — the `attempt-worktree` allocation/registration root; `:823-834` reads the
  worktree's actual head; `:915-924` composes the isolation port (`worktrees`, shared checkout) via
  `attempt-isolation.ts`.
- `packages/controller/src/app.ts:359,636` — lease/leadership subsystem and migration list (v2–v6) make workspace
  isolation + lease + claim saga one coherent owner; P-21 drill proved the restore path and zero staged operations.
- `packages/contracts/src/team.ts:385-395` — team revision/roster/limits (scheduling authority).

The platform primitives are **experimental** and explicit-composition-only:

- `ctx.forge` (`packages/experimental/forge/src/index.ts:221-223`; docs/subsystems/forge.md:5,81) reads change
  requests (PR/MR) from code hosts and can `merge(ref, request{headSha})` while the head is unchanged; the
  default-disabled forge bundle composes forge + GitHub provider + session binding + GUI panel + worktree tool.
- `ctx.worktrees` (docs/subsystems/worktrees.md:5,110-153; host catalog) creates retained checkouts, records
  `plugin:worktree/created`, and **reclaims a clean, unreferenced checkout when the creating Session is archived**
  (non-force `git worktree remove`; ignored files, skip-worktree/assume-unchanged edits are discarded; `retainOnArchive`
  is off by default — `docs/upgrade-guide/v0.2.2-rc.1/archive-worktrees/guide.md:5-11`).
- `ctx.agentTeams` (agent-team docs:78-92) publishes Team tasks through the Lead Session projection; it is an
  orchestration surface, not a run-host.

**Gap + risk proven by the read-only spike:** MyWork's isolation model assumes worktrees survive independently of
Session archive (the controller keeps `attempt_worktree` rows and cuts verification from them). The platform's
archive-triggered cleanup can delete a **clean** checkout that MyWork still references if the creating Session is
archived — the W1 `[R]` risk (plan `:93`). Conversely, re-hosting MyWork's integrator on `ctx.forge.merge` would
require a forge provider (hosting account, change-request model) and the experimental forge bundle, neither of which is
part of the MyWork deployment today; and `team-run` (A8) is a product-posture decision about using official Agent
Teams as the run host, not a drop-in service.

## Decision options

1. **Hosted integrator now: `ctx.forge.merge({headSha})` + `ctx.worktrees` for hosted checkouts + opt-in team-run.**
   - Rejected for campaign 29: requires the experimental forge/worktree bundles (default-disabled) and a code-host
     account whose change-request model MyWork does not use; would move isolation ownership to a Session-scoped
     experimental seam whose archive cleanup can delete MyWork-referenced checkouts (W1 `[R]`); `team-run` is a
     product-position choice with no evidence of demand yet.
2. **Keep MyWork ownership, add a compatibility bridge (recommended).** Keep `@dsh-mywork/worktree-adapter` as the
   only worktree creator/reader for attempts and the lease/claim saga as the only concurrency authority. If the
   platform's worktree service is ever enabled in the profile, mandate `retainOnArchive: true` (or `git worktree lock`)
   and register MyWork's `attempt_worktree` rows as references before any Session archive; alternatively never let a
   platform worktree be the attempt checkout. Borrow from the platform: typed change-request references
   (`changeRequestKey`, host/ref mapping) for future integrator UX, and the explicit non-force cleanup/refusal
   semantics (`WorktreeCleanup`, six refusal causes) that MyWork already mirrors. Defer forge merge, hosted worktrees
   and team-run to a later campaign behind explicit flags.
3. **Status quo.** No bridge; rely on the deployment never enabling the experimental worktree bundle (true today, but
   not a durable invariant — the profile is owner-editable).

## Evidence (read-only spikes, campaign 29; no runtime changes, zero mutations)

| Evidence | Source |
|---|---|
| MyWork worktree contract + typed refusals + separate git layer | `packages/contracts/src/worktree.ts:1-31` |
| `attempt-worktree` allocation/registration, head reader, isolation composition | `packages/controller/src/app.ts:376-438,790,823-834,915-924` |
| Lease/leadership + migration generations own isolation state | `packages/controller/src/app.ts:5,13,359,636` |
| Platform `ctx.forge.merge` signature (head-pinned) | `packages/experimental/forge/src/index.ts:221-223`; `packages/experimental/forge/src/types.ts:525`; `docs/subsystems/forge.md:5,51-81` |
| Platform `ctx.worktrees.create/restore/cleanupOf` + archive cleanup | `docs/subsystems/worktrees.md:104-153`; `packages/experimental/worktree/src/archive.ts` |
| Archive cleanup can delete a clean checkout; `retainOnArchive` off by default; ignored files discarded | `docs/upgrade-guide/v0.2.2-rc.1/archive-worktrees/guide.md:5-11` |
| W1 `[R]`: archiving a Session may delete a clean checkout — verify worktree-adapter/integrator | `.work/plan-v0.3/29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md:93` |
| Agent Teams task surface (no run-host API) | `docs/subsystems/agent-team.md:78-92`; host `agentTeams` catalog |
| W3 classification: A8 Tier 3, ADR + owner decision | `.work/plan-v0.3/29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md:197` |

Spike details and exact commands/exit codes: `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/p29-p31.md` §P-31.

## Consequences

- **Positive (option 2):** no experimental packages become load-bearing; MyWork keeps its proven isolation/lease
  invariants (P-21 drill: restore + zero staged operations); the archive-cleanup risk is documented and has an explicit
  guard (`retainOnArchive`/lock/reference) if the platform seam is enabled; no product-position change for team-run.
- **Negative:** MyWork keeps maintaining its own git/worktree adapter; a future hosted-mode feature (PRs/MRs, remote
  reviews) will need the forge bridge and an owner decision; if the platform worktree bundle is enabled without the
  guard, checkouts can be reclaimed by archive.
- **Migration sketch (if option 1 is chosen later):** (1) owner enables the forge/worktree bundles explicitly and
  sets `retainOnArchive: true`; (2) MyWork integrator gains a `HostedPort` implemented over `ctx.forge.merge`
  (head-pinned, refusal-typed) while the local worktree path stays the default; (3) worktree creation for hosted
  attempts uses `ctx.worktrees.create` + records the returned path in `attempt_worktree`; (4) archive handling:
  MyWork's `cleanupOf` consumer reads `worktree/cleanup` and never archives an attempt Session whose worktree is
  referenced; (5) `team-run` becomes an opt-in preset/config, never default.
- **Explicitly not adopted in campaign 29:** no `ctx.forge`/`ctx.worktrees`/`team-run` calls from MyWork bundles; no
  change to `@dsh-mywork/worktree-adapter` or lease semantics; no default enablement; no profile change.

## When to revisit

- If the owner decides to ship a hosted/PR-based review workflow (then forge integration becomes a product feature).
- If the platform's worktree service leaves experimental status, or if `archive` cleanup gains a reference count
  (the W1 `[R]` disappears).
- If MyWork's own worktree adapter needs git features the platform service already owns (clone reuse, restore,
  cleanup telemetry) and maintaining the adapter stops being justified.
