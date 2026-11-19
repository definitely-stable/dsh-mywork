# ADR-029 — Subagent transport: borrow `ctx.subagents` patterns, keep the MyWork attempt runtime (Tier 3)

- **Status:** Proposed (not adopted in campaign 29; owner decision required before adoption)
- **Date:** 2026-11-20 (campaign 29, task P-29 / board task-46)
- **Deciders:** owner (product), Lead (architecture); author m0-gates
- **Related:** `docs/subsystems/subagent.md`, `docs/subsystems/agent-team.md` (DSH 0.2.2-rc.5),
  plan A1 `ctx.subagents` (`.work/plan-v0.3/29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md:190`),
  W3 borrow report, MyWork contracts `agent-runtime.ts` / `team.ts`.

## Context

MyWork already owns a durable attempt/agent runtime and its own team-shaped contracts:

- `packages/contracts/src/agent-runtime.ts:214-217` defines `AgentRuntimeStatus.running` as the owner's answer
  read from the **durable session roster** — the same answer a rebuilt process receives; that durability is a
  MyWork contract, not a transport detail.
- `packages/contracts/src/team.ts:385-395` owns a team revision, roster and limits; `scheduler.ts:360-365` makes the
  roster authoritative for scheduling.
- `packages/controller/src/dsh-session.ts:1-40` is the *existing* platform boundary: it speaks structurally to
  `sessionController` (`create/inspect/resolveAgent/list/selectModel/prompt/cancel/follow`), `agents` and `commands`,
  keeps DSH out of the bundle build graph, and pins model/permission policy per attempt.

The platform now offers a first-class subagent transport (`ctx.subagents`, host-service catalog of this running
0.2.2 host): `startActivation` (with or without a pre-reserved child Session), continuation capability through
`prepareContinuable`, `resolveName/namesOf/rootOf`, `sendMessage`, `interrupt`, `drainDescendants`,
`listDescendants`, `registerProvider`, plus `@Remote prompt/interruptByUser`. The subsystem docs state that creation
ancestry, runtime ownership and communication belong to the subagent tree, every backend uses `startActivation`, and
historic children with unavailable descriptors stay discoverable as `mode: 'unknown'` without continuation
(`docs/subsystems/subagent.md:5-9,136-150`). Agent Teams adds shared tasks on top, and explicitly *replaced* the old
roster/mailbox delivery: historical roster/mailbox records remain decodable but are not projected, and "task changes do
not end inbox waits, add inbox messages, or start idle agents" (`docs/subsystems/agent-team.md:7,9,26,28,78-92`). The
`agentTeams` service exposes `setEnabled/createTask/getTask/listTasks/updateTask` only.

**Gap proven by the read-only spike:** the platform transport assumes *Session/Agent* identities and its own
continuation/notification model. MyWork attempts are keyed by durable `attemptId`/`runId` rows with their own lease,
claim saga and audit trail (`packages/controller/src/app.ts:359,636`; `packages/controller/src/attempt-run.ts:596`);
MyWork's roster is a *scheduling authority* over a workspace, not a subagent tree. There is no platform API that
accepts a MyWork attempt identity, and no MyWork API that consumes `SubagentActivation` without re-deriving ownership.

## Decision options

1. **Adopt `ctx.subagents` as MyWork's attempt transport now.** Replace `DshAgentRuntime`'s session binding and
   MyWork roster/mailbox with `startActivation`/`sendMessage`/`listDescendants`.
   - Rejected for campaign 29: it would make attempt durability and ownership depend on platform session-catalog
     descriptors (`mode: 'unknown'` loses continuation capability), break the lease/claim saga boundaries
     (`app.ts:359,636`) and the durable evidence model, and require a migration of historical attempts/teams with no
     compatibility layer. It also duplicates a capability MyWork already has, which the W3 cross-check classifies as a
     vendor-lock/ownership risk, not a gap.
2. **Borrow the patterns, keep MyWork's own runtime and roster (recommended).** Keep `dsh-session.ts` as the only
   platform seam. Concretely borrow: (a) *managed activation* semantics — one live activation per identity, explicit
   disposal that addresses that activation only; (b) *continuation capability flags* (`prepareContinuable` vs
   `start`) as an explicit refusal instead of an implicit fallback; (c) `namesOf/rootOf/resolveName` naming; (d)
   `drainDescendants` on teardown; (e) the "task updates are explicit messages, never an inbox side effect" rule.
   These are transport-neutral contracts; adopting them in MyWork's contracts does not move ownership to the platform.
3. **Status quo, defer with a revisit trigger.** Use option 2's patterns informally; revisit adoption when a platform
   capability appears that MyWork cannot reasonably own (e.g. cross-process subagent transport, official resumable
   child sessions over the network, or an external ACP backend requirement).

## Evidence (read-only spikes, campaign 29; no runtime changes)

| Evidence | Source |
|---|---|
| `ctx.subagents` method surface (activation, names, message, interrupt, drain, descendants, provider registry) | host `Service` inspect catalog, 2026-11-20; `docs/subsystems/subagent.md` |
| Every backend uses `startActivation`; `prepareContinuable` selects local creation vs one external execution | `docs/subsystems/subagent.md:5-9` |
| Historic roster/mailbox readable but not delivered/projected; task changes never end inbox waits | `docs/subsystems/agent-team.md:7,9,26,28,78-92` |
| `agentTeams` = `setEnabled/createTask/getTask/listTasks/updateTask` only (no transport/mailbox API) | host Service inspect catalog; `packages/team/agent-team/src/types.ts` |
| MyWork owns attempt/roster durability today | `packages/contracts/src/agent-runtime.ts:214-217`, `team.ts:385-395`, `packages/controller/src/app.ts:359,636`, `attempt-run.ts:596` |
| Existing platform seam is structural only | `packages/controller/src/dsh-session.ts:1-40` |
| W3 classification: A1 is Tier 3, ADR only, no default enablement | `.work/plan-v0.3/29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md:190` |

Spike details and exact commands/exit codes: `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/p29-p31.md` §P-29.

## Consequences

- **Positive (option 2):** no ownership/lock-in change; attempt durability, lease, claim saga and audit stay in
  MyWork's store; the platform seam remains swappable and unit-testable; the borrowed contracts give explicit
  continuation/refusal semantics instead of silent degradation; zero migration of historical sessions/teams.
- **Negative:** a future cross-process/remote subagent requirement will still need a platform bridge; MyWork keeps
  maintaining its own roster/mailbox semantics (small, documented surface); two naming vocabularies (attempt vs
  subagent) remain until a bridge exists.
- **Migration sketch (if adopted later):** add a `SubagentPort` beside `DshAgentRuntime`; adapt `startActivation` →
  `AgentRuntimeHandle` and `SubagentActivation.messages` → MyWork mailbox rows; keep `attemptId` as the durable key and
  store the platform `childId` as a secondary reference; run both behind a flag with a conformance suite comparing
  activation results, names and teardown; only then retire the internal path.
- **Explicitly not adopted in campaign 29:** no `ctx.subagents` calls from MyWork bundles, no default enablement, no
  contract/type migration. The product keeps `DshAgentRuntime` as the single seam.

## When to revisit

- If a MyWork requirement needs subagents that outlive one Host process, cross-machine delegation, or external ACP
  backends — the platform's activation model then buys real capability MyWork cannot own.
- If the platform exposes a durable attempt/roster import/export or a transport-neutral identity primitive.
- At the next platform minor bump after 0.2.2-rc.5 if `SubagentActivation` gains persistence APIs (check
  `docs/subsystems/subagent.md` and the package README).
