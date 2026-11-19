# p28-ui-borrows — P-28 remainder: SSE reconnecting state, apply-guard, semantic data-* (Tier 2 UI)

**Slice:** E3/M4, plan P-28 remainder (board task-48). **Owner:** m0-gates. **Date:** 2026-11-20 (post-M3).
**Status:** `READY_FOR_REVIEW` (browser visual acceptance = owner; live profile/cutover tarballs untouched).
**Boundaries held:** only `packages/web/src/client/*` + `tests/` + this evidence changed; **controller src, docs,
cutover scripts, live profile and cutover tarballs untouched**; no live deploy; no repack (live GUI stays on repack3;
a future repack is the owner's decision).

## 1. What was borrowed and where it landed

W3 sub-04 Tier-2 patterns, minimal scope (no redesign):

1. **Reconnecting vs terminal error.**
   - `packages/web/src/client/feed.ts` — `FeedState` gains `reconnectAttempts`, `lastAttemptAt`, `terminal`
     (permanent 4xx read ⇒ no retry scheduled; success/start reset them; every scheduled recovery attempt increments
     the count and stamps `lastAttemptAt`). Existing `link` semantics (`live/reconnecting/offline`) are unchanged.
   - `packages/web/src/client/view.ts` — the `reconnecting` link renders a **non-blocking banner** on top of the last
     board (`data-mw-banner="reconnecting"`, `role="status"`, `aria-live="polite"`, attempt count + last-try age +
     real Retry button) instead of a silent freeze; a terminal 4xx renders a named `BoardState kind="error"` with
     retry; when a degraded banner is already showing, it keeps precedence (one banner, existing B-33 contract).
2. **Apply-guard on a move in flight.** Reused the existing moves seam (`createBoardMoves` + `interaction.pending`,
   no new store): `MoveSheetView` computes `busy = sheet.sending || pending.includes(cardId)`, marks the sheet
   `aria-busy="true"` + `data-mw-apply="pending"`, and disables every action (targets, Up/Down, confirm) while the
   move is in flight; the store already restores `pending` after success/refusal. Card-level `aria-busy`/
   `data-mw-pending` behaviour is preserved.
3. **Semantic root attributes.** Panel root now carries `data-mw-state` (= panel state), `data-mw-connection`
   (= `live|connecting|reconnecting|offline|error`; terminal errors say `error`) and `data-mw-fail-state`
   (= the named boot fail state when one is shown), stable for tests/automation in addition to the existing
   `data-mw-panel`/`data-mw-board`/`data-mw-panel-state`. A11y preserved (`role="status"`, `aria-live`, `aria-busy`,
   focus rules); existing fail-state render/retry is untouched (its block keeps `data-mw-fail-state` + role/status;
   the existing suite now filters fail blocks by `role="status"` so the root duplicate is not miscounted).
4. **Locale.** New keys in `locales.ts` for both native dictionaries: `status.error`,
   `status.reconnecting.detail`, `status.retryAt`, `status.retrySoon`, `state.error.title`, `state.error.body`
   (ru native, en its own; de/es/fr/ja/pt/zh continue to share the English dictionary by reference, P-14).

## 2. RED-first and mutation/negative controls

The new suite `tests/web-p28-ui.test.mjs` (3 tests) was authored against the missing behaviour and was red on its
first run (missing reconnecting banner/attempt count, no terminal-error block; apply-guard assertions added with the
implementation). Final code is green; the two required negative controls were executed by mutating the **source**,
rebuilding the bundle and restoring the exact SHA:

| # | Mutation (source) | Rebuild | Test result | Restore |
|---|---|---|---|---|
| A | `view.ts`: reconnect-banner condition forced to `if (false)` — the reconnecting distinction is gone | exit 0 | **red** (`node --test tests/web-p28-ui.test.mjs` exit **1**) | `view.ts` SHA `230361A3…` restored (`match=True`), rebuild exit 0, suite green |
| B | `view.ts`: the in-flight `aria-busy` marker on the card removed — the apply-guard's visible disable/announce state is gone | exit 0 | **red** (suite exit **1**, the apply-guard test fails) | `view.ts` SHA restored (`match=True`), rebuild exit 0, suite green |

(Also tried mutating only the store's `pending` check; it stayed green because `beginDrag`/`openMenu` gate the second
gesture earlier — recorded honestly; the UI-disable mutation B is the applied guard that the suite pins.)

## 3. Verification (commands, exit codes)

All runs with pinned Node `v24.22.1`; builds under the repository build lock (`scripts/with-build-lock.mjs web`).

| # | Command | Exit | Observation |
|---|---|---|---|
| 1 | `node scripts/with-build-lock.mjs web node --max-old-space-size=8192 node_modules/tsdown/dist/run.mjs` (cwd `packages/web`) | 0 | `lib/index.js` 4.10 kB; build 883 ms |
| 2 | `node scripts/build-client.mjs` (cwd `packages/web`) | 0 | `lib/client.js` 224343 B written |
| 3 | `node --test tests/web-p28-ui.test.mjs tests/web-fail-state.test.mjs tests/web-board.test.mjs tests/web-moves.test.mjs tests/web-locales.test.mjs tests/preflight.test.mjs tests/boundaries.test.mjs` | **0** | **165 tests, 165 pass, 0 fail** (focused web + preflight + boundaries) |
| 4 | `tsc --noEmit -p tsconfig.json` (cwd `packages/web`) | **0** | no diagnostics |
| 5 | negative control A (above) | test **1** (red) | restored + rebuild 0 + green |
| 6 | negative control B (above) | test **1** (red) | restored + rebuild 0 + green |

Final SHA-256 (source of truth):

| File | SHA-256 | bytes |
|---|---|---|
| `packages/web/src/client/view.ts` | `230361A3F57B947C381377DF4FBE2ABA256F3FEF45FCDEA1F57A916EC5DE5860` | 88889 |
| `packages/web/src/client/feed.ts` | `F798B0A4A186DC8C1DD36EF2C319845CC183E3EEE159A92C5BC396EBDC1A42CB` | 19517 |
| `packages/web/src/client/locales.ts` | `94DFCF5B35E4FCF2371425E7A178BECF96D0677695F47A3D6D31D0849AE3BEC3` | 55721 |
| `packages/web/src/client/moves.ts` (unchanged) | `CAA2C28001ED368537136089D8D1D9DD69DEED7D44CDA5E0C98DACADE4CC7B23` | 22078 |
| `tests/web-p28-ui.test.mjs` (new) | `4DC46C7A037EB01A992F33F8605B310C4475CE90A11383297452558AC24F6B04` | 7490 |
| `tests/web-fail-state.test.mjs` (filter updated for root attr) | `8A1EB9334525D5F6F4493C8E5A75B146C49ACD924251921485F4B03F71FC94BA` | 9315 |
| built `packages/web/lib/client.js` | `B6426C3ECA02E23B8585F9F3ADF4FADFE951F539750211290B26B357C0A9508A` | 224343 |

## 4. Boundaries / not done (honest)

- **Browser/visual acceptance is the owner's**: this slice proves the rendered element tree, semantics, states and
  guards through the built bundle, not pixel/layout or real EventSource network behaviour.
- **Not deployed / not repacked**: live GUI remains on cutover repack3; cutover tarballs and live profile were not
  touched, and there is no new profile/apply step here.
- Reconnecting attempt count counts scheduled recovery attempts since the link left `live` (reset on a successful
  read/start); the last-try age is derived from the feed clock (`relativeAge`), not wall-clock timestamps.
- Terminal error is defined as a permanent HTTP 4xx snapshot answer; 5xx/timeouts stay retryable `offline`/
  `reconnecting`, deliberately.
- The degraded-state banner keeps precedence over the reconnect banner (one banner at a time), preserving the
  existing B-33 acceptance test; the connection state itself is still visible on the root attribute and header status.
- No product/default-enable changes; no data migration; no controller or docs edits.

## 5. Files changed

`packages/web/src/client/feed.ts`, `packages/web/src/client/view.ts`, `packages/web/src/client/locales.ts`,
`tests/web-p28-ui.test.mjs` (new), `tests/web-fail-state.test.mjs` (root-attribute-aware block filter);
built artifacts regenerated under the build lock (`packages/web/lib/*`, untracked build output policy unchanged).

**Status:** `READY_FOR_REVIEW` — P-28 Tier-2 UI borrows landed, focused suites + typecheck green, both negative
controls red-on-mutation and SHA-restored.
## 6. Post-gate fix (task-50): ui-attributes allowlist (2026-11-20)

P-24 gate on frozen HEAD `0869ffb` found one small regression from this slice: `tests/ui-attributes.test.mjs` was not in the P-28 focused set, so its exact `EXPECTED_ATTRIBUTES` allowlist missed the new anchors. Fixed in the test only (no product code): added, with P-28 comments and in sorted order, `data-mw-apply` (apply-guard), `data-mw-connection` (root connection state), `data-mw-reconnect-at` / `data-mw-reconnect-attempts` (reconnect banner), `data-mw-fail-state` (root fail-state mirror); all anchors remain `data-mw-*` and the test keeps its teeth.

| Command | Exit | Observation |
|---|---|---|
| `node --test tests/ui-attributes.test.mjs` | **0** | 2/2 pass; expected set == scanned set (58 anchors, all `data-mw-*`) |
| mutation: delete `data-mw-apply` from the allowlist → same command | **1** (red) | exact-set assertion fails, as intended; file SHA restored (`match=True`) |
| `node --test tests/ui-attributes.test.mjs tests/web-p28-ui.test.mjs tests/web-fail-state.test.mjs tests/web-board.test.mjs` | **0** | 49/49 pass (ui-attributes + adjacent P-28/fail-state/board suites) |

Final `tests/ui-attributes.test.mjs` SHA-256: `27E42B5CBAAF417E7806A55366113ECFF977DB91E9F5A4577E4E54DB8CD4CCC0`.
Lesson recorded: the P-28 focused set now includes `ui-attributes` (the namespace gate) alongside the web suites.
