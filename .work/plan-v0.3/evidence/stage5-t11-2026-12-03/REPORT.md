# T11 — board performance and bounded streaming (2026-12-03)

**Campaign:** [plan 33](../../33-STAGE5-T11-PERFORMANCE-2026-12-03.md).
**Base:** branch `stage5/board-surface`, HEAD `b619b26` plus the uncommitted
plans 31–32 slice (gate 2814/2814). T11 changes are layered on top; none of the
earlier slice is re-claimed here.
**Status:** implementation slice; owner acceptance remains separate. T11 is not
a Stage 5 closure.

## 1. Pinned environment

| Fact | Value |
|---|---|
| Node | `24.22.1` (portable `.tmp/toolchain/node-v24.22.1-win-x64/node.exe`) |
| SQLite | `3.53.4` (`node:sqlite`) |
| Beads | `1.3.4 (7ef2fd05e)` |
| Chrome | `158.0.8127.37` (headless, local install) |
| OS | Windows x64, 8 logical CPUs |
| Built packages | `packages/*/lib` from the current tree |

`TEMP`/`TMP` were outside the repository. Every JSON records Node, SQLite,
platform and the built-package sizes/mtimes/SHA-256; `bd` and Chrome versions
are added by the mode that used them (`environment.beads`/`environment.chrome`).

## 2. Measurements

The commands and raw JSON:

- `node scripts/bench-board.mjs --mode=projector --count=100,500,1000,2000 --cold=5 --warm=50`
  → [bench-projector.json](bench-projector.json)
- `node scripts/bench-board.mjs --mode=store --count=100,500,1000,2000 --cold=5 --warm=50`
  → [bench-store.json](bench-store.json)
- `node scripts/bench-board.mjs --mode=browser --count=100,500,1000,2000 --cold=5 --warm=50`
  → [bench-browser.json](bench-browser.json) (containment on);
  the pre-containment run is [bench-browser-before-containment.json](bench-browser-before-containment.json).
- `node scripts/bench-board.mjs --mode=beads --count=100 --cold=5 --warm=50`
  → [bench-beads-100.json](bench-beads-100.json)

Warm p95, milliseconds:

| Scale | projection | JSON | facts SQL | service snapshot | browser apply | menu open | browser commit | bd list | bd get |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | 0.547 | 0.102 | 0.595 | 0.784 | 0.2 | 15.84 | 49.655 | 1499.775 | 2266.267 |
| 500 | 1.775 | 0.416 | 2.086 | 2.948 | 0.555 | 14.275 | 48.155 | — | — |
| 1000 | 3.047 | 0.897 | 3.481 | 4.131 | 1.3 | 25.03 | 46.33 | — | — |
| 2000 | 6.309 | 1.523 | 7.179 | 9.211 | 1.61 | 50.08 | 46.305 | — | — |

The `bd` columns are measured at 100 cards (5 cold + 50 warm) because seeding
larger disposable Dolt workspaces through `bd import` took longer than the
campaign's process budget; the 500/1000/2000 board measurements are the
projector/store/browser runs, not a claim about `bd`. A cold `bd.startup`
(`bd context`) is 0.824 s p95.

Cold 2000 (5 samples): projection p95 7.958 ms, service snapshot p95 8.127 ms,
browser commit p95 142.44 ms, menu open p95 50.08 ms (warm), scroll p95
28.74 ms. The browser cold 2000 commit was **1 488 ms** before containment and
**142.44 ms** after it; that delta is the measured reason for the CSS change,
not a guess.

## 3. Targets

| Target | Result | Verdict |
|---|---|---|
| Warm snapshot 2000 after backend read ≤100 ms p95 | service snapshot p95 9.211 ms; projection+JSON 7.8 ms; facts SQL 7.179 ms | **met** |
| Keyboard/menu feedback ≤100 ms without network | menu open p95 50.08 ms; browser apply p95 1.61 ms | **met** |
| Visual interaction ≤200 ms p95 | warm browser commit p95 46.305 ms; cold 2000 142.44 ms | **met** |
| Scroll span | warm 2000 scroll p95 16.93 ms; cold 2000 scroll p95 28.74 ms | **measured** |
| SSE backlog bounded | one pending frame; real-HTTP test holds 10 000 emits without growth; 150 ms stall test closes | **met** |

The backend `bd` span is recorded separately and is not claimed against the
100 ms target: a `bd list` on this Windows/Dolt installation is ~1–3 s per
process (`bd list` p95 1.500 s, `bd get` p95 2.266 s at 100 cards). That is a
backend/transport property (the plan already refuses a 1 s remote SLO); the fix
for it is outside T11's board projection.

## 4. What changed

### 4.1 Benchmark harness

`scripts/bench-board.mjs` + `scripts/lib/bench-board-fixtures.mjs`:

- deterministic fixture generator: 100/500/1000/2000 cards, named body/metadata
  distribution (body p50 120 B, p95 2 KiB, max 8 KiB; metadata p50 0 B, p95
  512 B, max 4 KiB);
- modes `projector`, `store`, `beads`, `browser`, `all`; `store` drives the real
  `BoardReadService.snapshot()` (placements, memo, tidy, lease predicate) in
  addition to the `attemptsForTasks` SQL and the projector;
- spans `bd.startup`/`bd.list`/`bd.get`, `facts`, `projection`, `json`,
  `snapshot`, `transfer`, `client.apply`, `menu.open`, `dom.commit`, `scroll`;
- 5 cold + 50 warm by default; `--quick` is explicitly non-production and
  `--assert` refuses it (and any cold < 5 / warm < 50);
- raw samples, p50/p95/max/mean, bytes, heap/RSS where available;
- missing `bd`/Chrome/DSH checkout is `SKIP`, never PASS; skip messages strip
  machine-specific absolute paths;
- the environment records built-package sizes/mtimes/SHA-256 and adds `bd` /
  Chrome versions from the mode that ran;
- `--assert` fails on a missing sample or a measured miss and only checks the
  requested modes;
- `bench:board` script in `package.json`;
- `tests/bench-board.test.mjs` proves deterministic fixtures, the documented
  distribution, percentile arithmetic, the non-vacuous assertion and the
  `--quick` refusal.

### 4.2 SSE backpressure

`packages/controller/src/web-routes.ts`:

- a stream whose `write()` returns `false` no longer closes immediately;
- it keeps **one** latest invalidation (not a queue), sends it on `drain`, and
  ends the response after `BOARD_SSE_MAX_STALL_MS` (default 30 s, injectable for
  tests) so a reconnect gets a fresh snapshot;
- a blocked stream does not write heartbeats; close/dispose clears the pending
  frame, the stall timer and the `drain` listener; the stall path ends the
  response **and destroys the socket**, so a peer that never reads cannot retain
  an FD after the stream left `openStreams()`;
- `tests/board-backpressure.test.mjs` proves this over a real `http.Server`:
  10 000 emits after the first backpressure signal do not grow the server
  buffer; the latest frame is delivered on drain; a never-draining stream is
  ended at 150 ms and a fresh connection receives the current frame;
- the existing `tests/web-routes.test.mjs` pressure cases were updated to the
  new contract, not deleted.

### 4.3 Projection memo and lease boundary

`packages/controller/src/board-store.ts`, `board-read.ts`, `index.ts`:

- `saveProjection` updates `board_view.board_revision` only when the
  epoch-scoped `board_revision` row changed; a stale epoch moves neither row;
- `BoardPersistence.readView` reads the view without minting or resetting it;
- `BoardReadService` accepts a `writer` predicate; a follower reads placements
  and projects the same board but writes no memo and no tidy rows; a throwing or
  non-boolean predicate fails closed; `index.ts` passes the live lease predicate;
- when the same service flips from follower to writer, it keeps the higher of
  its local projection and the store's memo; a monotonic `saveProjection`
  refuses a lower same-epoch revision, and a refused save drops the local
  lineage so the next read adopts the store's winner instead of serving stale
  revisions forever;
- `tests/board-epoch.test.mjs` covers stale epoch, follower on a fresh store,
  follower with an unreadable memo, follower tidy, same-service takeover,
  follower-ahead promotion + published frame, refused-save recovery,
  non-boolean and throwing predicates.

### 4.4 Beads binding race

`packages/beads-adapter/src/adapter.ts`:

- same-process `bindAttempt` calls for one task are serialised; the second
  re-reads the revision the first metadata write produced and refuses as
  `STALE_REVISION`;
- the CLI still has no metadata CAS; `metadata-cas: false` is declared in the
  capability manifest, the docblock and the new test state that a cross-process
  writer relies on the `--if-status` guard, and a registry caller requiring the
  strong capability is refused;
- `tests/beads-adapter.test.mjs` adds a deterministic concurrent binding test
  (one winner, one stale refusal, one write) and a `metadata-cas` negotiation
  refusal.

### 4.5 Measured rendering remedy

`packages/web/src/client/styles.ts`:

- `.mw-card` uses `content-visibility: auto` and
  `contain-intrinsic-size: auto 120px`; cards stay mounted for focus/drag, but
  off-screen cards skip layout/paint;
- no new dependency and no virtualisation: the measured warm 2000 update is
  46.305 ms and the cold commit falls from ~1.5 s to ~142 ms, both under the
  200 ms interaction target;
- `tests/web-board.test.mjs` pins the two CSS declarations.

## 5. Focused verification

| Check | Result |
|---|---|
| `tests/bench-board.test.mjs` | 6/6 PASS |
| `tests/board-backpressure.test.mjs` | 3/3 PASS (real HTTP) |
| `tests/board-epoch.test.mjs` | 11/11 PASS |
| `tests/web-routes.test.mjs` | 36/36 PASS |
| `tests/board-read.test.mjs` | PASS |
| `tests/web-board.test.mjs`, `tests/ui-attributes.test.mjs`, `tests/web-p28-ui.test.mjs` | 44/44 PASS |
| `tests/browser-acceptance.test.mjs` | 1/1 PASS (headless Chrome) |
| `tests/beads-adapter.test.mjs` | 80/80 PASS (includes real-bd suite) |

## 6. What is not closed

- `bd` process latency (~1–3 s per list/get on this installation) is recorded,
  not optimised: it is a backend/transport cost, and the board read target is
  defined **after** the backend read. A remote-bd SLO remains a separate
  measurement.
- The `attempt(task_id, …)` index was not added: facts SQL p95 is 7.3 ms at 2000
  cards, so no schema allocation is justified by this measurement.
- Virtualisation was not added: containment meets the budget. If future
  snapshots carry much heavier bodies, re-measure before changing the DOM model.
- Stage 5 remains open: T05 remainder, T12/T14/T19/T20 and live visual
  acceptance are separate campaigns.
- The browser benchmark is a headless interaction measurement, not a human
  visual review.

## 7. Reproduction

```text
node scripts/bench-board.mjs --mode=projector --count=100,500,1000,2000 --cold=5 --warm=50
node scripts/bench-board.mjs --mode=store --count=100,500,1000,2000 --cold=5 --warm=50
node scripts/bench-board.mjs --mode=browser --count=100,500,1000,2000 --cold=5 --warm=50
node scripts/bench-board.mjs --mode=beads --count=100 --cold=5 --warm=50
node scripts/bench-board.mjs --mode=projector --count=2000 --warm=50 --assert
```

An all-mode `--assert` additionally requires a `bd` binary and a DSH checkout
with React; a missing prerequisite is reported as `SKIP` and makes that mode's
assertion fail, not pass.

## 8. Independent review

Two read-only reviewers inspected the slice. The first (full) found no
BLOCKER and six MAJOR items; all six were fixed before the final gate:

| Finding | Fix |
|---|---|
| store mode measured a projector proxy, not `BoardReadService` | store mode now seeds placements/facts and drives `BoardReadService.snapshot()`; `--assert` checks `snapshot` |
| keyboard target was a synthetic publish | browser harness opens the real `.mw-card-move` menu and records `menu.open`; `--assert` checks it |
| `--assert` passed on `--quick` (1 + 5) | `--assert` refuses `--quick` and cold<5/warm<50; tests cover both |
| environment omitted bd/Chrome versions and built hashes | built size/mtime/SHA-256, `bd --version` and `Browser.getVersion` are in the JSON; skip paths are sanitized |
| SSE stall left the socket open | stall now `res.destroy()`s after `res.end()`; the real-HTTP test waits for the client socket release |
| promoted follower could suppress a frame | promotion keeps the higher local lineage, `saveProjection` is monotonic and returns whether it wrote; tests cover follower-ahead + frame and refused-save recovery |
| real-bd metadata revision bump unproven | real-bd binding test asserts the revision changed |
| delta: refused save could pin a stale writer forever | a refused save clears `opened`/the local projection, so the next read re-opens the store's winner; test added |
| delta: store snapshot discarded its result | warm/cold store samples now carry `cards`/`panelState`, and `--assert` requires a ready 2000-card snapshot |
| delta: bundle identity missing | `environment.client` records the built client bundle's size/mtime/SHA-256 |
| delta: blocked dispose left the socket | `end()` destroys a blocked response on disposal too, not only at the stall bound |
| minor: fail-open writer, timer pairing, dead queue handler, fixture parity, bundle CSS, navigation nonce, cleanup | fixed; see the plan status |

The second (fast) review found no BLOCKER and one MAJOR (the promoted-follower
frame suppression), which is the fix above. A delta verification found one new
MAJOR introduced by the monotonic guard: a refused save left the serving writer
on its lower local lineage forever. It is fixed by clearing the cached view and
local projection on `saveProjection === false` and re-opening the store on the
next read; `tests/board-epoch.test.mjs` now covers that recovery. The delta
reviewer's remaining MINORs (snapshot cards/panelState, client-bundle hash,
blocked-dispose socket) are also fixed above. No open BLOCKER/MAJOR remains.

### 8.1 Canonical gate

Command (pinned Node, external TEMP/TMP, one build lock):

```text
cmd /c "set TEMP=C:\Users\Dmitry\AppData\Local\Temp\opencode&& set TMP=%TEMP%&&
  set npm_execpath=...\pnpm\12.4.2\bin\pnpm.mjs&&
  .tmp\toolchain\node-v24.22.1-win-x64\node.exe scripts\with-build-lock.mjs workspace
  .tmp\toolchain\node-v24.22.1-win-x64\node.exe scripts\workspace.mjs check"
```

Result: **exit 0**

- runtime: Node 24.22.1, SQLite 3.53.4, `sqliteWalResetSafe=true`, accepted;
- typecheck: 15 of 16 workspace projects;
- build: all packages;
- smoke: all steps passed;
- tests: **2837/2837**, fail/cancelled/skipped 0;
- plan citations: PASS (`scope=full`);
- ledgers: PASS (`scope=repository-only`);
- source fingerprint: 624 code/config/test files, aggregate
  `6cdf2e06cef6b8988ed436db8c79347dda1e911521f599033e108102edd08120`,
  pre/post match. Logs are in [gate/](gate/); the fingerprint command excludes
  `.work/`, `*.md`, `packages/*/lib`, temp and runtime files.

The gate ran after the refused-save and blocked-dispose delta fixes; it is the
final tree verified by the reviewers.

### 8.2 Remaining MINOR/NIT (disposition)

None is a blocker or a safety defect; they are recorded for a follow-up slice:

- a refused save can still publish its lower snapshot once before the next read
  re-opens the store's winner; the store is not corrupted and the next frame
  recovers;
- the refusal test asserts the recovered revision, not the durable rows after a
  third stable read;
- `savedMemo` is not cleared on refusal, and the `''` epoch sentinel is
  implicit;
- the benchmark's store `factsOf` is a static map; the SQL span measures
  `attemptsForTasks`, not the full review/decision/evidence/session fact reader;
- browser spawn has no child `'error'` handler; an all-mode `--assert` with
  `--cold=4` is handled but not separately tested;
- equal-revision same-epoch overwrite is deliberately allowed as the
  divergent-lineage tie-break and is not separately exercised;
- cold `client.apply`/`dom.commit` share the mount measurement; transfer is
  cold-only. The report relies on `menu.open` and `dom.commit`, not on
  `client.apply`, for targets.
