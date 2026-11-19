# ADR-030 — Board feed: keep MyWork's revisioned snapshot + SSE, borrow projection/change-feed patterns; no Typert RPC (Tier 3)

- **Status:** Proposed (not adopted in campaign 29; owner decision required before adoption)
- **Date:** 2026-11-20 (campaign 29, task P-30 / board task-46)
- **Deciders:** owner (product), Lead (architecture); author m0-gates
- **Related:** `docs/subsystems/session-projection.md`, host `sessionProjections`/`typert`/`typertGateway` services
  (DSH 0.2.2-rc.5), plan A3 Typert (`.work/plan-v0.3/29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md:192`),
  MyWork `board-read.ts` / `web-routes.ts` / client `feed.ts`.

## Context

MyWork's board feed is already a revisioned read model with an explicit carrier:

- `packages/controller/src/board-read.ts` — subscription-driven **polling** read (`BOARD_POLL_INTERVAL_MS`, a timer
  seam, "the poll stops with the last subscriber", §`:27,169,230-241,277-280,371-379,457`): every poll recomputes
  board facts into a snapshot envelope with `boardRevision`, `cursor`, `generatedAt`, `panelState`.
- `packages/controller/src/web-routes.ts:25,69,481` — `GET /api/mywork/v1/events` streams `text/event-stream` frames
  that carry only the revision/cursor; clients fetch the snapshot on revision change; the route is the P-19-accepted
  exact contract (MyWork JSON envelope, 401/403 fences).
- `packages/web/src/client/feed.ts:12,33` — client subscription: snapshot `{ok,value}` + SSE frames; resync by
  revision.

The platform's `sessionProjections` seam is the analogous primitive for **per-Session, log-derived** state:

- `docs/subsystems/session-projection.md:5` — registry (`ctx.sessionProjections`) folds every committed
  `session/event` through registered pure units; clients receive finished values, never fold domain events.
- `:110-127` — `ProjectionSnapshot { asOfSeq, values }`: one synchronous consistent read cut; `asOfSeq` is the shared
  watermark.
- `:129-155` — per-unit `ProjectionChangeListener` and event-level `ProjectionEventChangeListener(changes[], seq)`;
  publication fires only when a raw view changes by `Object.is`; object-valued views must preserve their reference.
- `packages/session/session-projection/src/index.ts:493` — `onEventChanged` registration.
- Host catalog also exposes `typert` (generated schema registry: `register/get/list/toJSONSchema`,
  `getPackage/listPackages`) and `typertGateway` (`invoke`, `stream`, `hasLiveClient`, `registerRemoteEvents`) — the
  RPC/feed wire for platform plugins and clients.

**Gap proven by the read-only spike:** projections are keyed by `Session` and driven by the *committed session log*.
The MyWork board is a **workspace aggregate** over MyWork's own SQLite store (board views, placements, operations,
task fences; `packages/controller/src/app.ts:359` lists migrations v2–v6), computed from many sessions and store
tables, with its own `boardRevision`/`cursor` idempotency and a batch-fact read model. Re-hosting it on
`sessionProjections` would require inventing a Session-shaped pseudo-log for the board and moving the store into the
platform projection registry — a second source of truth, not a simplification. Typert RPC would additionally require
generated schema/build integration for the MyWork client and version negotiation across the GUI/controller boundary;
the GUI already ships its own typed fetch/SSE client.

## Decision options

1. **Migrate the board feed to `sessionProjections` + Typert TFeed/RPC now.** Replace polling + SSE with projection
   `changes[]`/`stateVersion` and Typert `typertGateway.invoke/stream`.
   - Rejected for campaign 29: projections are Session-scoped and log-derived; the board is workspace-scoped and
     store-derived — the mapping is forced. The migration would duplicate state (projection registry + MyWork store),
     complicate the accepted P-19 route/envelope contract, and add a codegen/RPC toolchain for no observable product
     gain. It also contradicts the campaign's seam-first posture (W2 14-seam conformance) by adding a 15th moving part.
2. **Borrow the semantics, keep the carrier (recommended).** Keep `board-read.ts` + `/v1/events` SSE. Adopt from the
   projections design: (a) one synchronous consistent cut with an explicit watermark (`boardRevision` + `asOfSeq`-like
   `cursor` already present; make the watermark monotonic and expose it on every read); (b) a `changes[]`-shaped
   incremental frame so clients can apply per-key deltas instead of a full refetch when only a panel changed;
   (c) `Object.is`-style publication suppression for unchanged panels (fingerprint already exists in `board-read.ts`
   around `:457`); (d) the "clients receive finished values, never fold events" rule. Typert RPC: defer; revisit only
   if a second platform-typed consumer (not the MyWork GUI) needs the board feed.
3. **Status quo.** Keep polling every interval and full resync; no incremental frames.

## Evidence (read-only spikes, campaign 29; no runtime changes, zero mutations)

| Evidence | Source |
|---|---|
| Current carrier: poll timer + subscription lifecycle | `packages/controller/src/board-read.ts:27,121-124,169,230-241,277-280,371-379,457` |
| Current SSE route/contract (P-19 accepted) | `packages/controller/src/web-routes.ts:25,69,481`; host probe evidence P-19 `probe4` |
| Client consumes snapshot + SSE revision frames | `packages/web/src/client/feed.ts:12,33` |
| Platform snapshot contract `{asOfSeq, values}` | `docs/subsystems/session-projection.md:110-127` |
| Platform change feeds (unit + event level, `Object.is` publication) | `docs/subsystems/session-projection.md:129-155`; `packages/session/session-projection/src/index.ts:493` |
| Typert registry + gateway method surface | host `Service` inspect catalog (`typert`, `typertGateway`), 2026-11-20 |
| Board is store-scoped, not Session-scoped | `packages/controller/src/app.ts:359` (migration list); MyWork `controller.sqlite` tables (P-21 drill probe) |
| W3 classification: A3 Tier 3, ADR only | `.work/plan-v0.3/29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md:192` |

Spike details and exact commands/exit codes: `.work/plan-v0.3/evidence/platform-0.2.2-2026-11-19/p29-p31.md` §P-30.

## Consequences

- **Positive (option 2):** no second source of truth; the accepted P-19 HTTP contract stays intact; incremental
  frames reduce full-snapshot refetches for large boards; the watermark/fingerprint rules become explicit and testable
  in isolation; no codegen dependency.
- **Negative:** the board feed remains a MyWork-owned carrier (maintenance); the incremental-frame work is product
  work with measurable cost (bandwidth/latency tests) that must be scheduled, not assumed; two revision vocabularies
  (`boardRevision`, `asOfSeq`) stay separate by design and must be documented (done here).
- **Migration sketch (if adopted later):** introduce a `BoardFeed` port with `snapshot()`, `changes(sinceCursor)` and
  `subscribe()`; implement it over the current store; expose `changes[]` on a new SSE frame type with client fallback
  to full snapshot; measure payload/latency before/after. A `sessionProjections` adapter is only a candidate
  implementation if a Session-bound consumer appears.
- **Explicitly not adopted in campaign 29:** no projection registration, no Typert RPC endpoint, no change to the
  `/v1/events` contract or the `board/snapshot` envelope; no default enablement.

## When to revisit

- If the board becomes genuinely per-Session (a per-session board view with a session log as the only input).
- If two clients need a shared, platform-generated board feed contract (then Typert TFeed becomes attractive).
- If board snapshot cost (payload/latency) crosses the measurement budget agreed for `/v1/events`.
