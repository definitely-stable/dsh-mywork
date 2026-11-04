# GUI adoption — 2026-11-04

## Scope and provenance

The user approved adoption of the colorful GUI into `H:/Repo/DSH-MyWork`, branch `stage5/board-surface`, removal of the Closed column, a desktop layout fitting all columns, and an update to continuation plan 24 considering Claude's active T05-B. The preview worktree was based on `8c2a9f7`; destination HEAD before transfer was `1ffb1b7`. Ten scoped GUI/test files were transferred with a three-way merge, using the saved inherited baseline where appropriate. Original GUI bytes, merge inputs, inherited diff and research logs are retained under `.tmp/gui-preview/` in the destination. No backend states, zones, APIs, migrations or movement rules were changed by this adoption. Claude's uncommitted `attention.attempt-end-unknown` translations and runtime work were preserved.

## Result

- Six visible lanes: queue, ready, active, review, error, done. Closed semantic mapping remains for terminal-state recognition and cancellation menu labels, but has no column/status button. All-status count excludes hidden history.
- At panel width >=1100 all six columns share available width without horizontal overflow; at 640–1099 readable 264 px columns scroll without a visible scrollbar; below640 sections stack. Native vertical lane scrolling remains.
- Side inspector at >=1460 (1100 board +360 seat); modal below, fullscreen on a phone. Full labels, explicit priority, original pastel colors, active/review strips2.2s, entry200ms/exit150ms and server-confirmed190ms feedback retained. Reduced-motion support is preserved.
- Old persisted closed focus falls back to all visible lanes; hidden expanded tasks do not suppress focus return. A closed-only snapshot gets an honest empty-board message, without declaring the task graph empty. Cancellation remains available in the move menu, with the original reason validation.
- Independent final review found one P2: external cancellation/removal of the selected task deleted the focused inspector. Fixed using layout cleanup, closing a native dialog before returning focus to All only if focus belonged to that inspector. The regression failed before the fix and passed afterward; unrelated focus is preserved.

## Verification

- Initial adoption regressions: six RED cases before implementation; then93/93 GUI+route tests. Hidden old inspector focus regression: RED then GREEN. The external-removal regression: RED then GREEN. Final targeted suite:95/95 PASS after all fixes; workspace typecheck and smoke PASS.
- Built-in browser:28 cases, ru/en × light/dark × viewport360/640/820/1102/1280/1462/1920. Six lanes, no page overflow, no clipped lane/status/navigation labels; desktop lanes fit completely. Note the fixture's2 px frame border, hence viewport1102 exercises a1100 px panel. Raw matrix: [validation JSON](gui-adoption-validation-2026-11-04.json).
- At1920 the aside leaves all lanes fitting. At1280 a native modal opens. A synthetic external snapshot cancelling GUI-03 while its modal held focus removed the card and inspector, updated visible count8→7 and returned focus to All. No move-store focus request was injected. This checks client behavior, not a production external service.
- Screenshot: `C:/Users/Dmitry/.codex/visualizations/2026/11/03/01a19f6a-2384-77f0-b89c-d231dae6d139/gui-adopted-six-columns-1280.jpg`.
- `corepack pnpm -r run build` initially passed. A repeated full `check` hit V8 heap OOM in parallel DTS builds; environment concurrency alone did not serialize them. Explicit `corepack pnpm -r --workspace-concurrency=1 run build` passed. The requested separate memory diagnosis is in its own chat; its investigation is separate from GUI validation and no OS settings were changed by this GUI task.
- `check-plan-citations`, repository-only `ledger-sync`, `git diff --check`: PASS. Existing line-reference advisories remain.

## Boundaries

The isolated fixture serves the actual built client from H:/Repo/DSH-MyWork with its own SQLite data. It does not run or change the work DSH profile. Existing broader design-research proposals (FLIP, custom drag preview/autoscroll, virtualization) are not implemented. Production performance and screen-reader certification remain outside this adoption.

## Integration and cleanup record

During validation Claude committed T05-B (`d4cd2b3`) and began T05-C; continuation plan24 was refreshed to this actual point. The GUI review and changes do not close that runtime work. Old comparison server19688 was stopped; preview now serves code from the main H: checkout (PID7264 at handoff). The saved baseline and raw research were copied to the destination before cleanup. Native `archive_worktree` rejected the C: preview checkout with `The task's primary checkout cannot be removed.` It remains protected as this chat's primary checkout; no forced deletion or reset was attempted.

## Final acceptance follow-up

All five web/UI suites passed together through the repository runner:102/102 (`web-board`, `web-moves`, `web-routes`, `ui-attributes`, `ui-package`). The two legacy UI acceptance expectations were updated explicitly: six visible lanes, the current exact data-mw anchor set, and persisted inspector selection rather than a blanket ban on transient useState. Scope, focus and module-loader guarantees remain tested.

The full repository attempt did not pass:389/539 observations passed,150 failed, largely because planner/execution build outputs were absent during that run on the concurrently changing checkout; two failures were the legacy UI expectations fixed above. This is not a green full-repository gate. Targeted102/102, workspace typecheck/smoke, serial build, plan citations, ledger-sync and diff checks are reported separately. No repeated long Beads run was used to disguise this limitation.

GUI integration commit:1b7f63c on stage5/board-surface. Backend working changes remain outside the GUI commit.
