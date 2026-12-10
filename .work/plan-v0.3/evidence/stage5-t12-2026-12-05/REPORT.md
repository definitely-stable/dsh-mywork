# T12 — bulk moves, keyboard navigation, and accessibility (2026-12-05)

**Campaign:** [Plan 24 §T12](../../24-STAGE5-CONTINUATION-2026-11-02.md#t12-bulk-клавиатура-и-полная-доступность), B-34/B-35/B-39.
**Base:** branch `stage5/board-surface`, commit `79f80e1` (plans 31–33 and T11 performance slice landed).
**Status:** implementation slice; owner acceptance (including live NVDA + DSH host visual sign-off) remains separate. T12 implementation does not close Stage 5.

## 1. Delivered scope

1. **Multiselect & explicit scope (`packages/web/src/client/board/selection.ts`, `view.ts`):**
   - Pointer toggle checkboxes (`.mw-card-select`), keyboard `Space` (toggle), `Shift+Space` (range within lane), `Ctrl/Meta+A` (lane-scoped select-all), and `Escape` (priority clear).
   - Visible `BulkBar` (`[data-mw-bulk-bar]`) showing selected count, explicit scope (`[data-mw-bulk-scope]` lane name or `multi`), and server batch cap guard (`BOARD_MOVE_BATCH_MAX = 20`, `[data-mw-bulk-limit]`).
   - Selection automatically reconciles against snapshot updates (dropping cards that left the board or moved to `closed`).
2. **Intersection & replay-safe batch moves (`packages/web/src/client/board/moves.ts`, `moves.ts`):**
   - Legal targets for bulk moves are the exact intersection of `legalDropTargets` across all selected cards; targets requiring an attention reason route through the reason step in `BulkMoveSheetView`.
   - Executes as a single `POST api/mywork/v1/board/moves` (`{ operationId, intents }`) with member keys `${batchOperationId}:${index}`.
   - Mixed per-card outcomes (`succeeded` / `replayed` / `refused` / `unknown`) are rendered per row in `BulkReportView` (`[data-mw-bulk-report]`) without rolling back succeeded cards; `retryBulk()` replays the exact `batchOperationId` and full `intents` participant list.
3. **Keyboard navigation, search, & focus retention (`packages/web/src/client/board/keyboard.ts`, `view.ts`, `index.ts`):**
   - Roving `tabIndex` (`0` on active card, `-1` on other cards), `ArrowUp`/`ArrowDown` within lane, `ArrowLeft`/`ArrowRight` across non-empty lanes, `Home`/`End` and `Ctrl/Meta+Home`/`End`, `M` (single or bulk move), `Alt+ArrowUp`/`ArrowDown` reorder, `Enter` (inspector), `/` (search focus), and `Escape` priority chain (`bulk-sheet -> move-sheet -> attention-sheet -> inspector -> selection -> bulk-report`).
   - Deterministic focus fallback (`next sibling -> previous sibling -> lane header -> all-lanes control`) persisted in `BoardUiState.lastFocus` so focus never drops to `document.body` on card removal, move-sheet close, or bulk report dismissal.
   - `Announcer` stamps selection announcements using `moves.now()` so selection feedback stays monotonic even when feed `state.now` lags behind moves.
4. **Themes, WCAG AA contrast, & 400% zoom reflow (`packages/web/src/client/styles.ts`, `locales.ts`):**
   - `--mw-*` host-token-only CSS (zero hex/rgb/hsl literals in `styles.ts` and built `lib/client.js`), explicit opaque `Canvas` backing for wallpaper mode, `prefers-contrast: more` + `forced-colors: active` (including `.mw-button`/`.mw-button-primary` borders), `prefers-reduced-motion: reduce`, `44px` coarse-pointer targets, `320px` reflow (`@container mw-board`), and full `en` + `ru` locale parity.

## 2. Verification & live headless-Chrome acceptance

| Check | Result | Notes |
|---|---|---|
| `workspace.mjs runtime` | **PASS** | Node `24.22.1`, SQLite `3.53.4`, `sqliteWalResetSafe=true` |
| `workspace.mjs typecheck` | **PASS** | 15 of 16 workspace projects (`tsc --noEmit`) |
| `workspace.mjs build` | **PASS** | Built all workspace packages + `packages/web/lib/client.js` |
| `workspace.mjs smoke` | **PASS** | All smoke steps green |
| `scripts/run-tests.mjs tests/**/*.test.mjs` | **2873/2873 PASS** | External `TEMP`/`TMP`; `fail 0, cancelled 0, skipped 0` (12 suites) |
| `scripts/t12-browser-acceptance.mjs` | **PASS** | Headless Chrome + DSH `0.2.2-rc.5` React UMD; zero console/page errors |

Measured live headless-Chrome facts (`scripts/t12-browser-acceptance.mjs`):
- Light mode card title contrast: **21:1** (`>= 4.5:1`), `Ctrl+A` capped at `20` of `22`, `Shift+Space` range selection (`3` cards), bulk intersected targets `["blocked","cancelled"]`, partial batch + exact `operationId` replay on retry, `Escape` on bulk sheet and report returning focus to a card, and `R-2` removal falling back deterministically to `R-3`.
- Dark + `prefers-contrast: more` + `prefers-reduced-motion: reduce` + `ru` locale: `contrastRatio: 17.21` (`rgb(240, 246, 252)` on `rgb(18, 18, 18)`), `cardAnimation: "none"`, `cardTransitionDuration: "0s"`, Russian labels rendered intact without mid-word chip splitting.
- 400% zoom reflow (`320x640` CSS viewport): `docScrollWidth: 320 <= innerWidth: 320`, `panelScrollWidth: 320 <= panelClientWidth: 320`.

Screenshots captured in this directory:
- `t12-light-bulk-partial.png`
- `t12-dark-high-contrast-ru.png`
- `t12-reflow-320px.png`

## 3. Independent review & open boundaries

- **Independent read-only review:** initial verdict `FAIL` (0 BLOCKER, 3 MAJOR, 3 MINOR, 4 NIT):
  - MAJOR-1 (`closeBulkSheet`/`executeBatch`/`dismissBulkReport` focus drop): fixed via `returnFocus` + `returnTo: 'card'` in `moves.ts` and `uiState.activeTaskId` preference in `view.ts`.
  - MAJOR-2 (`Announcer` discarding selection announcements when `state.now < env.now()`): fixed via `moves.now()` clock alignment and regression test in `tests/web-board.test.mjs`.
  - MAJOR-3 (`t12-browser-acceptance.mjs` dark tokens, live contrast/reduced-motion/Shift+Space/`panelScrollWidth` assertions): fixed and re-run (`PASS`).
  - MINOR-5/6 & NITs (`unwatch` in-place state recomputation, pending-card bulk guard, `forced-colors` primary button border, `.mw-chip-label` `break-word`, `.mw-search` width, `selection.cleared`, dead branch cleanup): fixed.
  - MINOR-4 (`step()` sets `returnTo: 'toggle'`): preserved intentionally because existing `tests/web-moves.test.mjs` asserts `returnTo === 'toggle'` after keyboard `Alt+Arrow` reorder.
- **Remaining boundaries:** live NVDA screen-reader walkthrough and visual inspection inside the live DSH host shell remain owner acceptance; `T13/T14/T15/T16/T18/T19/T20` and `T05` remainders remain open.
