# 33 — Stage 5 T11: measured board performance and bounded streaming, 2026-12-03

**Goal.** Close T11 on evidence rather than intuition: build a reproducible
benchmark for the board read path (100/500/1000/2000 cards), measure it on the
pinned runtime, then fix only the bottlenecks the measurements confirm: the SSE
slow-client path, the projection-memo/lease boundary, the Beads metadata
capability, and — only if the browser data requires it — a bounded rendering
strategy.

**Spec.** [Plan 24 §T11](24-STAGE5-CONTINUATION-2026-11-02.md), B-32/S5-08…11.
**Base.** Branch `stage5/board-surface`, HEAD `b619b26` plus the uncommitted
plans 31–32 slice (gate 2814/2814, pinned Node 24.22.1). This campaign does not
re-run or re-claim that gate as its own.

**Date:** 2026-12-03 (Asia/Yekaterinburg). **Status:** implementation slice;
owner acceptance remains separate. T11 is not closed until the measurements,
the focused regressions and the canonical gate are recorded.

---

## 1. What T11 actually asks for

| Requirement | Evidence the plan requires |
|---|---|
| Separate spans | `bd` startup/list/get, facts SQL, projection, JSON, transfer, client apply, DOM commit, scroll |
| Scale | 100 / 500 / 1000 / 2000 cards with a named body/metadata distribution |
| Sampling | 5 cold + at least 50 warm observations per configuration; p50/p95; raw samples |
| Environment | Node/SQLite/Beads/browser/device pins recorded with the result |
| Slow SSE | bounded bytes/age; one latest invalidate while blocked; close for resnapshot past the bound |
| Stale projection | two readers / lease takeover cannot let a follower overwrite the memo or leadership counters |
| Beads metadata | deterministic concurrent-update regression; no invented CAS; explicit capability when CAS is absent |
| Virtualisation | only when DOM/browser data violates the budget; no new dependency without measured need |
| Targets | warm snapshot 2000 after backend read ≤100 ms p95; keyboard/menu feedback ≤100 ms without network; visual interaction ≤200 ms p95; SSE backlog bounded |

The targets are gates for this campaign, not a claim that every configuration
will meet them. A miss is recorded and either fixed or explicitly deferred.

## 2. Invariants

1. **One authority.** No second store, scheduler, lease, audit or client state.
   The benchmark reads the same built packages and the same projector as the
   product.
2. **Measurement before change.** The harness is committed before a production
   code change it is meant to justify; every fix names the span it moves.
3. **Real HTTP for backpressure.** The slow-client proof uses a real
   `http.Server` and a real socket that stops reading, not a mocked `write()`.
4. **No durable replay.** SSE remains an invalidation stream; a client that
   falls behind is closed and reconnects to a fresh snapshot.
5. **No hidden mutation.** The follower path of the board read service never
   writes the projection memo or `board_view`; the leader path keeps the
   existing durable counters.
6. **No invented CAS.** A Beads capability is `true` only when the CLI command
   verifies it; absent CAS is declared `false` and a strong caller is refused
   or uses the documented status guard.
7. **No AI attribution, no runtime data, no generated dependency.**

## 3. Work items

### P1 — benchmark harness

**Files:** `scripts/bench-board.mjs` (create), `tests/bench-board.test.mjs`
(create), `package.json` (`bench:board` script).

- [x] P1-1. Deterministic fixture generator: zone mix, title/body sizes,
  metadata sizes, dependencies, a named distribution (p50 body 120 B, p95 2 KiB,
  max 8 KiB; metadata p50 0, p95 512 B, max 4 KiB), fixed seed.
- [x] P1-2. Modes: `projector` (pure projector + JSON), `store` (real SQLite
  store, `attemptsForTasks` and the board read service), `beads` (real `bd`
  workspace seeded through `bd import`), `browser` (built client bundle in
  headless Chrome), `all`.
- [x] P1-3. Spans: `bd.startup`, `bd.list`, `bd.get`, `facts.sql`, `snapshot`,
  `projection`, `json`, `transfer`, `client.apply`, `menu.open`, `dom.commit`,
  `scroll`; raw samples and p50/p95/max; snapshot bytes; heap/RSS where the
  runtime exposes it.
- [x] P1-4. Sampling: 5 cold + 50 warm per configuration; `--quick` is an
  explicit developer mode and never claims production numbers. A missing `bd`,
  Chrome or DSH checkout is a `SKIP` with a reason, never a PASS.
- [x] P1-5. Environment fingerprint: Node, SQLite, `bd` version, Chrome
  version, platform/arch, CPU count, built package mtimes; JSON output is the
  canonical evidence file.
- [x] P1-6. `--assert` reads the targets from §1 and exits non-zero on a
  measured miss; the default run only reports, so a slow developer machine does
  not fail the canonical gate.
- [x] P1-7. `tests/bench-board.test.mjs` proves the generator is deterministic,
  the percentiles are correct, a missing dependency is `SKIP`, and the
  `--assert` decision uses measured p95, not a literal.

### P2 — measurement and triage

- [x] P2-1. Run `bench:board` on pinned Node 24.22.1 with external TEMP/TMP;
  record `projector`, `store`, `browser` JSON at all four scales and `beads` at
  100 cards (larger disposable Dolt seeds exceeded the campaign's process
  budget; the board scale is measured without `bd`). Raw reports are under
  `evidence/stage5-t11-2026-12-03/`.
- [x] P2-2. Triage each target: met, missed-and-fixed, or missed-and-deferred
  with the measured number and the reason. No target is silently dropped.
- [x] P2-3. If `facts.sql` is a confirmed miss, add the `attempt(task_id, …)`
  index through the allocator; if not, leave the schema alone and record why.

### P3 — bounded SSE backpressure

**Files:** `packages/controller/src/web-routes.ts`, `tests/web-routes.test.mjs`,
`tests/board-backpressure.test.mjs` (create).

- [x] P3-1. Replace “first `write=false` closes” with one latest invalidate:
  while blocked, keep at most one pending frame; on `drain`, send the latest
  frame; past `BOARD_SSE_MAX_STALL_MS`, end the stream so the client reconnects
  to a fresh snapshot. Bytes and age are both bounded.
- [x] P3-2. Heartbeat/close/dispose clear the pending frame and the stall timer;
  a closed stream writes nothing; the existing `closeAll`/`maxStreams` behaviour
  is unchanged.
- [x] P3-3. `tests/board-backpressure.test.mjs` uses a real HTTP server and a
  client that stops reading. It proves: server memory does not grow with
  10 000 invalidates; one latest frame is delivered after drain; a stalled
  stream is closed at the age bound; a reconnect receives the current snapshot;
  heartbeat/close path leaves no timer or listener.
- [x] P3-4. Update the existing SSE pressure tests to the new contract instead of
  deleting their negative controls.

### P4 — projection memo and lease boundary

**Files:** `packages/controller/src/board-read.ts`,
`packages/controller/src/board-store.ts`, `packages/controller/src/index.ts`,
`tests/board-read.test.mjs` (extend), `tests/board-epoch.test.mjs` (create).

- [x] P4-1. `saveProjection` updates `board_view.board_revision` only when the
  epoch-scoped `board_revision` row changed. A stale epoch cannot move the
  view's counter.
- [x] P4-2. The read service accepts a `writer` predicate (default `true`); a
  follower reads placements and projects, but does not save the memo, tidy
  placements or write `board_view`. `index.ts` passes the live lease predicate.
- [x] P4-3. Regression: two readers over one real store, lease held by A only;
  B reads repeatedly; A's memo and `board_view` stay A's; after takeover B
  writes again; a stale-epoch save changes no row.
- [x] P4-4. Doctor/read paths remain read-only: no new writes in `snapshot()`
  when the follower predicate is false.

### P5 — Beads metadata capability

**Files:** `packages/beads-adapter/src/adapter.ts`,
`packages/contracts/src/taskgraph.ts` (only if a new capability key is
required), `tests/beads-adapter.test.mjs`.

- [x] P5-1. Established by a deterministic concurrent test that the CLI offers
  no metadata CAS. `metadata-cas: false` is declared in the capability manifest
  (alongside the existing `guarded-batch: false`), `metadata-set` means only
  “can write a key”, and the docblock states that `--if-status` is a status
  guard, not revision CAS for metadata. A registry caller requiring
  `metadata-cas` is refused by negotiation.
- [x] P5-2. A per-task in-process serialisation removes the observed
  lost-update in one controller; the cross-process status-guard boundary is
  recorded rather than overclaimed.
- [x] P5-3. The capability enumeration and refusal-path tests stay exhaustive.

### P6 — measured fixes only

- [x] P6-1. `attempt(task_id, …)` index only if P2-3 confirmed it.
- [x] P6-2. Browser rendering: if the 2000-card interaction misses 200 ms p95,
  apply the smallest measured remedy. Prefer CSS `content-visibility` /
  containment over a new dependency; a real windowing layer requires the
  measured number and a separate review. If the target is met, leave the DOM
  mounted and record the number.
- [x] P6-3. No speculative cache of authority data; any cache names its
  revision/invalidation source.

### P7 — evidence, docs, gate, review

- [x] P7-1. `evidence/stage5-t11-2026-12-03/REPORT.md`: base/head, pins, raw
  JSON, target table, fixes, misses and deferrals.
- [x] P7-2. README and plan 24 §1.1 append-only status; plan-v0.3 README pointer.
- [x] P7-3. Focused tests, then the canonical gate on pinned Node with no
  parallel build/test; source fingerprint before/after; `check:plan` and
  `check:ledgers`. Gate: exit 0, 2837/2837, fingerprint 624 files / `6cdf2e06…`,
  pre/post match.
- [x] P7-4. Independent read-only review (fresh subagent): BLOCKER/MAJOR/MINOR/NIT
  with file:line and reproduction; fix every BLOCKER/MAJOR and re-run the
  affected tests and the gate. Two reviews plus two delta passes; all
  BLOCKER/MAJOR fixed; remaining MINOR/NIT recorded in the report.

## 4. Acceptance

- `scripts/bench-board.mjs` reproduces the recorded numbers on the pinned
  runtime, and its `--assert` decision is based on measured p95.
- `tests/board-backpressure.test.mjs` proves bounded bytes/age and a fresh
  reconnect snapshot over real HTTP.
- `tests/board-epoch.test.mjs` proves a follower cannot overwrite the leader's
  memo/`board_view` and a stale epoch changes nothing.
- Beads metadata CAS is either implemented and proven or explicitly `false`
  with a refusal path; no document claims a guard the CLI does not provide.
- Every T11 target is marked met, fixed or deferred with a number.
- `check:plan`, `check:ledgers`, focused suites and the full canonical gate are
  green; independent review has no open BLOCKER/MAJOR.
- Stage 5 is not claimed closed; T12/T14/T19/T20 remain separate.

## 5. Stop conditions

- A benchmark change alters production behaviour before a measured miss names
  it.
- The slow-client test cannot be made deterministic over real HTTP; stop and
  report the flake rather than mocking the socket.
- A fix requires a second authority, durable SSE replay, a new dependency, or
  a schema allocation without a confirmed SQL miss.
- The canonical gate is run while another build/test holds the workspace lock.
- A measured target is missed and the proposed remedy is “raise the target”.

## 6. Status

Append-only after implementation.

- **P1/P2:** `scripts/bench-board.mjs` + `scripts/lib/bench-board-fixtures.mjs`
  with projector/store/beads/browser modes, 5 cold + 50 warm, raw JSON and
  `--assert`; `tests/bench-board.test.mjs` 6/6 PASS. The raw reports are under
  `evidence/stage5-t11-2026-12-03/`. 2000-card warm p95: projection+JSON
  ≈7.8 ms, facts SQL ≈7.2 ms, service snapshot ≈9.2 ms, browser apply ≈1.6 ms,
  menu open ≈50.1 ms, commit ≈46.3 ms. The `attempt(task_id, …)` index was not
  added: its measured span is 7.2 ms.
- **P3:** SSE now keeps one latest invalidation while blocked, flushes it on
  `drain`, and ends the stream at `BOARD_SSE_MAX_STALL_MS` (default 30 s).
  `tests/board-backpressure.test.mjs` 3/3 PASS over a real HTTP server;
  `tests/web-routes.test.mjs` 36/36 PASS.
- **P4:** stale epochs move neither `board_revision` nor `board_view`; a
  follower uses `readView`, writes no memo/tidy rows and does not reset an
  unreadable memo; a throwing or non-boolean writer predicate fails closed; the
  same service does not regress counters when it acquires the lease; a refused
  save re-opens the store's winner.
  `tests/board-epoch.test.mjs` 11/11 PASS.
- **P5:** same-process `bindAttempt` writes for one task are serialised; the
  loser gets `STALE_REVISION`. `metadata-cas: false` is declared; the CLI still
  has no metadata CAS, the cross-process `--if-status` boundary is documented,
  and a registry caller requiring the strong capability is refused.
  `tests/beads-adapter.test.mjs` 80/80 PASS, including the real-bd suite.
- **P6:** the `attempt` index was not justified; virtualisation was not needed.
  `.mw-card` uses `content-visibility: auto` + `contain-intrinsic-size`; the
  measured cold 2000 commit fell from ≈1.5 s to ≈142 ms and the warm update is
  ≈46.3 ms. `tests/web-board.test.mjs`, `ui-attributes`, `web-p28-ui` 44/44 PASS.
- **P7:** evidence report written; README/plan 24/plan-v0.3 README updated.
  Canonical gate exit 0, **2837/2837**, runtime/typecheck/build/smoke/plan/
  ledgers green, source fingerprint 624 files pre/post match. Two independent
  read-only reviews plus delta passes: all BLOCKER/MAJOR fixed; remaining
  MINOR/NIT are recorded in the report. T12/T14/T19/T20 remain separate; Stage 5
  is not closed.

See `evidence/stage5-t11-2026-12-03/REPORT.md`.
