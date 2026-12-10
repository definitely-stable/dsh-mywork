/**
 * The panel stylesheet (B-29), shipped as text and injected by the plugin's own
 * lifecycle effect, so unloading the plugin removes it (B-26: no trace after
 * dispose — the platform's CSS-modules injector never removes its tag).
 *
 * Every colour is a host token (`--dsw-*`, `packages/ui-theme` in the platform)
 * bridged into a private `--mw-*` name. The bridge sits on the panel root and
 * not on `:root`: the platform defines its `--dsw-alias-*` tokens on `body`, so
 * a `:root` declaration would resolve every alias to its fallback. Fallbacks
 * are CSS system colours or named colours — never a hex, RGB or HSL literal —
 * so the panel stays legible outside a themed host and the bundle
 * carries no palette of its own. Light and dark need no rule here: the host
 * swaps the alias values under `body[data-ds-dark-theme]`, and every tint below
 * is a `color-mix` of those aliases.
 *
 * The layout follows the panel's width through a container query, with the
 * thresholds of `board/layout.ts`.
 *
 * Moves (B-34, B-35) add one visual rule: while a card is dragged, a lane the
 * server allows is outlined in its own tone and every other lane recedes and
 * says why. The drag never lights a target the server would refuse.
 * @module
 */

import { BOARD_INSPECTOR_MIN_WIDTH_PX, BOARD_LIST_MAX_WIDTH_PX, BOARD_STRIP_MAX_WIDTH_PX } from './board/layout.ts'

/** Tag identity of the injected style element. */
export const STYLE_TAG_ID = '@dsh-mywork/web/board.css'

const strip = BOARD_STRIP_MAX_WIDTH_PX - 0.02
const list = BOARD_LIST_MAX_WIDTH_PX - 0.02
const inspector = BOARD_INSPECTOR_MIN_WIDTH_PX - 0.02

/** The stylesheet text. */
export const BOARD_CSS = `
[data-mw-panel] {
  --mw-bg: var(--dsw-alias-bg-base, Canvas);
  --mw-surface: var(--dsw-alias-bg-layer-1, Canvas);
  --mw-surface-raised: var(--dsw-specific-input-major, var(--mw-surface));
  --mw-fill-quiet: var(--dsw-alias-bg-module-platform, color-mix(in oklab, CanvasText 4%, Canvas));
  --mw-text: var(--dsw-alias-label-primary, CanvasText);
  --mw-text-2: var(--dsw-alias-label-secondary, color-mix(in oklab, CanvasText 72%, Canvas));
  --mw-text-3: var(--dsw-alias-label-secondary, color-mix(in oklab, CanvasText 72%, Canvas));
  --mw-text-dim: var(--dsw-alias-label-secondary, color-mix(in oklab, CanvasText 72%, Canvas));
  --mw-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in oklab, CanvasText 6%, transparent));
  --mw-pressed: var(--dsw-alias-interactive-bg-active, color-mix(in oklab, CanvasText 10%, transparent));
  --mw-line-1: var(--dsw-alias-border-l1, color-mix(in oklab, CanvasText 10%, transparent));
  --mw-line-2: var(--dsw-alias-border-l2, color-mix(in oklab, CanvasText 16%, transparent));
  --mw-line-3: var(--dsw-alias-border-l3, color-mix(in oklab, CanvasText 28%, transparent));
  --mw-accent: var(--dsw-alias-state-business-primary, royalblue);
  --mw-success: var(--dsw-alias-state-success-primary, seagreen);
  --mw-warn: var(--dsw-alias-state-warn-primary, darkorange);
  --mw-warn-text: var(--dsw-alias-state-warn-label, var(--mw-warn));
  --mw-danger: var(--dsw-alias-state-error-primary, crimson);
  --mw-idle: var(--dsw-alias-state-idle-primary, gray);
  --mw-link: var(--dsw-alias-link, LinkText);
  --mw-primary-fill: var(--dsw-alias-button-primary-fill, CanvasText);
  --mw-primary-hover: var(--dsw-alias-button-primary-hover, color-mix(in oklab, CanvasText 82%, Canvas));
  --mw-on-primary: var(--dsw-alias-label-primary-foreground, Canvas);
  --mw-focus-width: var(--dsw-focus-ring-width, 2px);
  --mw-focus-color: var(--dsw-focus-ring-color, var(--mw-accent));
  --mw-radius-sm: var(--dsw-radius-sm, 8px);
  --mw-radius-md: var(--dsw-radius-md, 12px);
  --mw-radius-lg: var(--dsw-radius-lg, 16px);
  --mw-shadow: var(--dsw-elevation-soft, 0 1px 2px color-mix(in oklab, CanvasText 8%, transparent));
  --mw-shadow-lift: var(--dsw-elevation-panel, 0 6px 18px color-mix(in oklab, CanvasText 12%, transparent));
  --mw-font: var(--ds-font-family, system-ui, sans-serif);
  --mw-ease: var(--ds-ease-in-out, cubic-bezier(.4, 0, .2, 1));
  --mw-ease-out: var(--ds-ease-out, cubic-bezier(.23, 1, .32, 1));
  --mw-fast: var(--ds-transition-duration-fast, .1s);
  --mw-normal: var(--ds-transition-duration, .2s);

  --mw-tone-idle: var(--mw-idle);
  --mw-tone-info: color-mix(in oklab, var(--mw-success) 50%, var(--mw-accent));
  --mw-tone-accent: var(--mw-accent);
  --mw-tone-warn: var(--mw-warn);
  --mw-tone-danger: var(--mw-danger);
  --mw-tone-success: var(--mw-success);
  --mw-tone-muted: var(--mw-text-3);

  container: mw-board / inline-size;
  box-sizing: border-box;
  height: 100%;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  background: var(--mw-bg);
  color: var(--mw-text);
  font-family: var(--mw-font);
  font-size: 13px;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
}
[data-mw-panel] *, [data-mw-panel] *::before, [data-mw-panel] *::after { box-sizing: inherit; }

[data-mw-tone="idle"] { --mw-tone: var(--mw-tone-idle); }
[data-mw-tone="info"] { --mw-tone: var(--mw-tone-info); }
[data-mw-tone="accent"] { --mw-tone: var(--mw-tone-accent); }
[data-mw-tone="warn"] { --mw-tone: var(--mw-tone-warn); }
[data-mw-tone="danger"] { --mw-tone: var(--mw-tone-danger); }
[data-mw-tone="success"] { --mw-tone: var(--mw-tone-success); }
[data-mw-tone="muted"] { --mw-tone: var(--mw-tone-muted); }

.mw-card-toggle { all: unset; cursor: pointer; border-radius: 4px; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; max-width: 100%; width: 100%; }
.mw-card-toggle:focus-visible,
.mw-card:focus-visible,
.mw-card-select:focus-visible,
[data-mw-panel] button:focus-visible,
[data-mw-panel] input:focus-visible,
[data-mw-panel] select:focus-visible,
[data-mw-panel] textarea:focus-visible,
[data-mw-panel] a:focus-visible,
[data-mw-panel] [tabindex]:focus-visible {
  outline: var(--mw-focus-width) solid var(--mw-focus-color);
  outline-offset: 2px;
}

/* ---- header & search ------------------------------------------------- */
.mw-head {
  flex: none;
  display: grid;
  gap: 14px;
  padding: 20px 24px 16px;
  border-bottom: 0.5px solid var(--mw-line-1);
}
.mw-head-row { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.mw-head-tools { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; min-width: 0; }
.mw-search {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 260px;
  max-width: 380px;
  min-width: 0;
}
.mw-search-input {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 36px;
  padding: 6px 10px;
  border-radius: var(--mw-radius-sm);
  border: 1px solid var(--mw-line-2);
  background: linear-gradient(var(--mw-surface), var(--mw-surface)), Canvas;
  color: var(--mw-text);
  font: inherit;
}
.mw-search-input::placeholder { color: var(--mw-text-2); opacity: 1; }
.mw-search-clear { flex: none; }
.mw-title { margin: 0; font-size: 20px; font-weight: 650; letter-spacing: -0.01em; line-height: 1.2; }
.mw-subtitle { margin: 2px 0 0; color: var(--mw-text-3); font-size: 12.5px; }
.mw-status { display: flex; align-items: center; gap: 12px; color: var(--mw-text-3); font-size: 12px; white-space: nowrap; }
.mw-link-state { display: inline-flex; align-items: center; gap: 6px; color: var(--mw-text-2); font-weight: 550; }
.mw-pulse { width: 8px; height: 8px; border-radius: 50%; background: var(--mw-tone); box-shadow: 0 0 0 3px color-mix(in oklab, var(--mw-tone) 22%, transparent); }
.mw-status-sep { width: 1px; height: 12px; background: var(--mw-line-2); }

/* ---- labelled status navigation ------------------------------------- */
.mw-rail { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.mw-seg {
  all: unset; box-sizing: border-box; display: inline-flex; align-items: center; gap: 8px;
  min-height: 36px; max-width: 100%; padding: 7px 10px; border-radius: var(--mw-radius-sm);
  border: 1px solid transparent; color: var(--mw-text-2); cursor: pointer;
  transition: background .1s var(--mw-ease-out), border-color .1s var(--mw-ease-out);
}
.mw-seg-top { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.mw-seg-top::before { content: ""; width: 6px; height: 6px; flex: none; border-radius: 50%; background: var(--mw-tone); }
.mw-seg-label { font-size: 12px; font-weight: 550; overflow-wrap: anywhere; }
.mw-seg-count { min-width: 20px; padding: 0 5px; border-radius: 5px; background: var(--mw-hover); text-align: center; color: var(--mw-text); font-size: 12px; font-weight: 650; }
.mw-seg:not(.mw-all) { background: color-mix(in oklab, var(--mw-tone) 7%, var(--mw-bg)); border-color: color-mix(in oklab, var(--mw-tone) 18%, transparent); }
@media (hover: hover) and (pointer: fine) { .mw-seg:hover { background: var(--mw-hover); } }
@media (hover: hover) and (pointer: fine) { .mw-seg:not(.mw-all):hover { background: color-mix(in oklab, var(--mw-tone) 12%, var(--mw-bg)); } }
.mw-seg:not(.mw-all)[aria-pressed="true"] { background: color-mix(in oklab, var(--mw-tone) 15%, var(--mw-bg)); border-color: color-mix(in oklab, var(--mw-tone) 50%, var(--mw-line-2)); }
.mw-seg:active { background: var(--mw-pressed); }
.mw-seg[aria-pressed="true"] { border-color: var(--mw-line-2); background: var(--mw-surface); color: var(--mw-text); }
.mw-all { font-size: 12px; font-weight: 600; margin-right: 4px; }

/* ---- banners --------------------------------------------------------- */
.mw-banner {
  flex: none;
  margin: 12px 24px 0;
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: 12px;
  padding: 10px 12px 10px 14px;
  border-radius: var(--mw-radius-md);
  border: 0.5px solid color-mix(in oklab, var(--mw-tone) 45%, var(--mw-line-1));
  background: linear-gradient(color-mix(in oklab, var(--mw-tone) 9%, var(--mw-surface)), color-mix(in oklab, var(--mw-tone) 9%, var(--mw-surface))), Canvas;
  color: var(--mw-text);
}
.mw-banner-icon { color: var(--mw-tone); display: inline-flex; }
.mw-banner-title { font-weight: 600; }
.mw-banner-body { color: var(--mw-text-2); }
.mw-button {
  all: unset;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--mw-radius-sm);
  border: 0.5px solid var(--mw-line-2);
  background: var(--mw-surface);
  color: var(--mw-text);
  font-weight: 550;
  font-size: 12.5px;
  transition: background var(--mw-fast) var(--mw-ease), transform var(--mw-fast) var(--mw-ease-out);
}
@media (hover: hover) and (pointer: fine) { .mw-button:hover { background: var(--mw-hover); } }
.mw-button:active:not(:disabled) { background: var(--mw-pressed); transform: scale(.98); }
.mw-button:focus-visible:active { transform: none; }
.mw-button[disabled] { cursor: default; opacity: .45; background: var(--mw-surface); }
.mw-button-primary { border-color: transparent; background: var(--mw-primary-fill); color: var(--mw-on-primary); }
@media (hover: hover) and (pointer: fine) { .mw-button-primary:hover { background: var(--mw-primary-hover); } }
/* A waiting primary button keeps its fill: the plain disabled rule above would
   put its light label on a light surface and make "Moving…" invisible. */
.mw-button-primary[disabled], .mw-button-primary[disabled]:hover { background: var(--mw-primary-fill); }
.mw-icon-button {
  all: unset;
  cursor: pointer;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: var(--mw-radius-sm);
  color: var(--mw-text-3);
}
@media (hover: hover) and (pointer: fine) { .mw-icon-button:hover { background: var(--mw-hover); color: var(--mw-text); } }

/* ---- the move answer ------------------------------------------------- */
.mw-notice {
  /* Over the lanes, not in their flow: an answer must not shift the cards the
     person is looking at. Bottom-left, where the sheet (bottom-right) is not. */
  position: absolute;
  left: 24px;
  bottom: 24px;
  z-index: 6;
  width: min(440px, calc(100% - 48px));
  margin: 0;
  box-shadow: var(--mw-shadow-lift);
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: 12px;
  padding: 10px 10px 10px 14px;
  border-radius: var(--mw-radius-md);
  border: 0.5px solid color-mix(in oklab, var(--mw-tone) 45%, var(--mw-line-1));
  background: linear-gradient(color-mix(in oklab, var(--mw-tone) 9%, var(--mw-surface)), color-mix(in oklab, var(--mw-tone) 9%, var(--mw-surface))), Canvas;
}

/* ---- bulk bar & per-card bulk results -------------------------------- */
.mw-bulk-bar {
  flex: none;
  margin: 12px 24px 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 14px;
  border-radius: var(--mw-radius-md);
  border: 1px solid color-mix(in oklab, var(--mw-accent) 45%, var(--mw-line-2));
  background: linear-gradient(var(--mw-surface-raised), var(--mw-surface-raised)), Canvas;
  box-shadow: var(--mw-shadow);
  min-width: 0;
  max-width: calc(100% - 48px);
}
.mw-bulk-info { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; min-width: 0; }
.mw-bulk-count { font-weight: 650; color: var(--mw-text); }
.mw-bulk-scope {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 550;
  color: var(--mw-text-2);
  background: var(--mw-fill-quiet);
  border: 0.5px solid var(--mw-line-2);
  overflow-wrap: anywhere;
}
.mw-bulk-limit { font-size: 12px; font-weight: 550; color: var(--mw-warn-text); overflow-wrap: anywhere; }
.mw-bulk-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.mw-bulk-results {
  flex: none;
  margin: 12px 24px 0;
  display: grid;
  gap: 8px;
  padding: 12px 14px;
  border-radius: var(--mw-radius-md);
  border: 1px solid var(--mw-line-2);
  background: linear-gradient(var(--mw-surface-raised), var(--mw-surface-raised)), Canvas;
  box-shadow: var(--mw-shadow);
  min-width: 0;
  max-width: calc(100% - 48px);
}
.mw-bulk-results-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.mw-bulk-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
  max-height: 220px;
  overflow-y: auto;
}
.mw-bulk-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  padding: 6px 10px;
  border-radius: var(--mw-radius-sm);
  border: 0.5px solid var(--mw-line-1);
  background: var(--mw-fill-quiet);
  font-size: 12px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.mw-bulk-item[data-mw-bulk-outcome="succeeded"] {
  border-color: color-mix(in oklab, var(--mw-success) 45%, var(--mw-line-1));
  color: color-mix(in oklab, var(--mw-success) 60%, var(--mw-text));
}
.mw-bulk-item[data-mw-bulk-outcome="replayed"] {
  border-color: color-mix(in oklab, var(--mw-accent) 45%, var(--mw-line-1));
  color: color-mix(in oklab, var(--mw-accent) 60%, var(--mw-text));
}
.mw-bulk-item[data-mw-bulk-outcome="refused"] {
  border-color: color-mix(in oklab, var(--mw-danger) 45%, var(--mw-line-1));
  color: color-mix(in oklab, var(--mw-danger) 72%, var(--mw-text));
}
.mw-bulk-item[data-mw-bulk-outcome="unknown"] {
  border-color: color-mix(in oklab, var(--mw-warn) 50%, var(--mw-line-1));
  color: var(--mw-warn-text);
}

/* ---- lanes ----------------------------------------------------------- */
/* Each lane is its own vertical scroller under a fixed header: a lane with more
   cards than fit keeps its background around all of them, and its header never
   slides over a card. The lanes row scrolls sideways only. */
.mw-lanes {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(var(--mw-lane-count, 6), minmax(0, 1fr));
  grid-template-rows: minmax(0, 1fr);
  gap: 12px;
  padding: 16px 24px 24px;
  overflow-x: hidden;
  overflow-y: hidden;
}
.mw-lanes, .mw-lane-body, .mw-sheet { scrollbar-width: none; scroll-behavior: smooth; }
.mw-lanes::-webkit-scrollbar, .mw-lane-body::-webkit-scrollbar, .mw-sheet::-webkit-scrollbar { display: none; }
.mw-lanes:focus-visible, .mw-lane-body:focus-visible { outline-offset: -3px; }
.mw-lane {
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  border-radius: var(--mw-radius-lg);
  background: linear-gradient(color-mix(in oklab, var(--mw-tone) 4%, var(--mw-fill-quiet)), color-mix(in oklab, var(--mw-tone) 4%, var(--mw-fill-quiet))), Canvas;
  border: 0.5px solid var(--mw-line-1);
}
.mw-lane-head {
  position: relative;
  flex: none;
  z-index: 1;
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: 8px;
  padding: 14px 14px 10px;
  min-height: 58px;
  border-radius: var(--mw-radius-lg) var(--mw-radius-lg) 0 0;
  background: inherit;
}
.mw-lane-head::before {
  content: "";
  position: absolute;
  left: 14px;
  right: 14px;
  top: 0;
  height: 3px;
  border-radius: 0 0 3px 3px;
  background: var(--mw-tone);
}
.mw-lane-glyph { color: var(--mw-tone); display: inline-flex; }
.mw-lane-label { margin: 0; font-weight: 620; font-size: 13px; min-width: 0; overflow-wrap: anywhere; }
.mw-lane-count {
  min-width: 24px;
  padding: 1px 7px;
  border-radius: 999px;
  text-align: center;
  font-size: 12px;
  font-weight: 650;
  color: var(--mw-text);
  background: color-mix(in oklab, var(--mw-tone) 14%, transparent);
}
.mw-lane-hint { grid-column: 1 / -1; display: inline-flex; align-items: center; gap: 5px; color: var(--mw-warn-text); font-size: 11.5px; font-weight: 550; }
.mw-lane-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 10px 12px;
}
.mw-lane-body > * { flex: none; }
.mw-lane-empty {
  margin: 4px 0 0;
  padding: 18px 8px;
  text-align: center;
  color: var(--mw-text-dim);
  font-size: 12px;
  border: 0.5px dashed var(--mw-line-2);
  border-radius: var(--mw-radius-md);
}

/* ---- cards ----------------------------------------------------------- */
.mw-card {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  overflow-wrap: anywhere;
  gap: 8px;
  padding: 11px 12px 10px;
  border-radius: var(--mw-radius-md);
  background: linear-gradient(var(--mw-surface), var(--mw-surface)), Canvas;
  border: 0.5px solid var(--mw-line-1);
  box-shadow: var(--mw-shadow);
  cursor: pointer;
  /* T11: a 2000-card board keeps every card mounted for focus and drag, but
     off-screen cards need not pay layout/paint. The auto value remembers a real
     size after the first render; the initial estimate is a placeholder. */
  content-visibility: auto;
  contain-intrinsic-size: auto 120px;
  transition: box-shadow var(--mw-normal) var(--mw-ease), border-color var(--mw-fast) var(--mw-ease), transform var(--mw-normal) var(--mw-ease);
}
@media (hover: hover) and (pointer: fine) { .mw-card:hover { border-color: var(--mw-line-2); box-shadow: var(--mw-shadow-lift); } }
.mw-card[data-mw-selected] {
  border-color: var(--mw-accent);
  box-shadow: inset 0 0 0 1.5px var(--mw-accent), var(--mw-shadow);
  background: linear-gradient(color-mix(in oklab, var(--mw-accent) 9%, var(--mw-surface)), color-mix(in oklab, var(--mw-accent) 9%, var(--mw-surface))), Canvas;
}
.mw-card[data-mw-card-expanded] { border-color: color-mix(in oklab, var(--mw-tone) 45%, var(--mw-line-2)); box-shadow: var(--mw-shadow-lift); }
.mw-card[data-mw-live] { overflow: hidden; }
.mw-card[data-mw-live]::before {
  content: "";
  position: absolute;
  left: 0;
  width: 50%;
  top: 0;
  height: 2px;
  background: linear-gradient(90deg, transparent, var(--mw-tone), transparent);
  animation: mw-progress 2.2s linear infinite;
}
.mw-card-top { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 6px 8px; }
.mw-card-top .mw-chip { justify-self: start; }
.mw-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 2px 8px 2px 7px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  color: color-mix(in oklab, var(--mw-tone) 50%, var(--mw-text));
  background: color-mix(in oklab, var(--mw-tone) 13%, transparent);
  white-space: normal;
}
.mw-chip-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--mw-tone); flex: none; }
.mw-chip-label { min-width: 0; overflow-wrap: break-word; }
.mw-priority { display: inline-flex; font-size: 12px; font-weight: 600; color: var(--mw-text-2); }
.mw-priority[data-mw-urgent] { color: color-mix(in oklab, var(--mw-danger) 72%, var(--mw-text)); }
.mw-card-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
  color: var(--mw-text);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}

.mw-card-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 10px; color: var(--mw-text-3); font-size: 12px; }
.mw-card-id { color: var(--mw-text-2); font-weight: 600; }
.mw-meta-item { display: inline-flex; align-items: center; gap: 4px; }
.mw-attention {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 8px;
  align-items: start;
  padding: 7px 9px;
  border-radius: var(--mw-radius-sm);
  background: color-mix(in oklab, var(--mw-danger) 9%, transparent);
  color: color-mix(in oklab, var(--mw-danger) 72%, var(--mw-text));
  font-size: 12px;
  font-weight: 550;
}
.mw-attention > span:first-child { display: inline-flex; padding-top: 1px; }
.mw-details { display: grid; gap: 6px; padding-top: 8px; border-top: 0.5px solid var(--mw-line-1); color: var(--mw-text-2); font-size: 12px; }
.mw-details dl { margin: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
.mw-details dt { color: var(--mw-text-3); }
.mw-details dd { margin: 0; overflow-wrap: anywhere; }

/* ---- moves: drag, drop targets, the sheet ----------------------------- */
[data-mw-board] { position: relative; }
.mw-card[draggable="true"] { cursor: grab; }
.mw-card[draggable="true"]:active { cursor: grabbing; }
.mw-card-tools { display: inline-flex; align-items: center; gap: 4px; }
.mw-card-select {
  all: unset;
  box-sizing: border-box;
  cursor: pointer;
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  border: 1.5px solid var(--mw-line-3);
  background: var(--mw-surface);
  color: var(--mw-on-primary);
  font-size: 12px;
  font-weight: 700;
  flex: none;
  opacity: .72;
  transition: opacity var(--mw-fast) var(--mw-ease), background var(--mw-fast) var(--mw-ease), border-color var(--mw-fast) var(--mw-ease);
}
@media (hover: hover) and (pointer: fine) { .mw-card:hover .mw-card-select, .mw-card-select:hover { opacity: 1; border-color: var(--mw-accent); } }
.mw-card:focus-within .mw-card-select,
.mw-card-select:focus-visible,
.mw-card[data-mw-selected] .mw-card-select,
.mw-card-select[aria-checked="true"],
.mw-card-select[aria-pressed="true"] {
  opacity: 1;
}
.mw-card[data-mw-selected] .mw-card-select,
.mw-card-select[aria-checked="true"],
.mw-card-select[aria-pressed="true"] {
  border-color: var(--mw-accent);
  background: var(--mw-accent);
  color: var(--mw-on-primary);
}
.mw-card-move { opacity: 0; transition: opacity var(--mw-fast) var(--mw-ease); }
@media (hover: hover) and (pointer: fine) { .mw-card:hover .mw-card-move { opacity: 1; } }
.mw-card:focus-within .mw-card-move, .mw-card-move:focus-visible { opacity: 1; }
/* A touch laptop reports a hovering mouse too: any coarse pointer shows the
   button, at a size a finger can hit. */

.mw-card[data-mw-dragging] { opacity: .4; transform: scale(.98); box-shadow: none; }
.mw-card[data-mw-pending] { opacity: .65; overflow: hidden; }
.mw-card[data-mw-pending]::after {
  content: "";
  position: absolute;
  inset: auto auto 0 0;
  width: 40%;
  height: 2px;
  border-radius: 2px;
  background: linear-gradient(90deg, transparent, var(--mw-accent), transparent);
  animation: mw-progress 1.1s linear infinite;
}
.mw-move-reason {
  margin: 0;
  padding: 6px 9px;
  border-radius: var(--mw-radius-sm);
  background: color-mix(in oklab, var(--mw-tone) 7%, transparent);
  color: var(--mw-text-2);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.mw-move-reason-label { margin-right: 6px; color: var(--mw-text-3); font-weight: 600; }

.mw-lane { transition: opacity var(--mw-normal) var(--mw-ease), box-shadow var(--mw-normal) var(--mw-ease), background var(--mw-normal) var(--mw-ease); }
/* The drop affordance is the host's action colour, not the lane's tone: an
   idle-toned lane must be as clearly "you can drop here" as a coloured one. */
.mw-lane[data-mw-drop="legal"] {
  background: color-mix(in oklab, var(--mw-accent) 7%, var(--mw-fill-quiet));
  box-shadow: inset 0 0 0 1.5px color-mix(in oklab, var(--mw-accent) 70%, transparent);
}
.mw-lane[data-mw-drop="home"] { box-shadow: inset 0 0 0 1px var(--mw-line-2); }
.mw-lane[data-mw-drop="refused"] { opacity: .46; }
.mw-lane[data-mw-drop="refused"] .mw-card { pointer-events: none; }
.mw-drop-note {
  grid-column: 1 / -1;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 560;
  color: var(--mw-text-2);
}
.mw-lane[data-mw-drop="legal"] .mw-drop-note { color: color-mix(in oklab, var(--mw-accent) 80%, var(--mw-text)); }
/* The gap the card would land in. Its negative margins take back exactly the
   flex gap it adds, so showing it moves no card. */
.mw-drop-line {
  position: relative;
  flex: none;
  height: 3px;
  margin: -5.5px 6px;
  border-radius: 2px;
  background: var(--mw-accent);
  box-shadow: 0 0 0 3px color-mix(in oklab, var(--mw-accent) 18%, transparent);
  pointer-events: none;
}
.mw-drop-line::before { content: ""; position: absolute; left: -3px; top: -2.5px; width: 8px; height: 8px; border-radius: 50%; background: inherit; }
.mw-seg[data-mw-drop="legal"] { background: color-mix(in oklab, var(--mw-tone) 14%, transparent); box-shadow: inset 0 0 0 1.5px var(--mw-tone); }
.mw-seg[data-mw-drop="refused"] { opacity: .45; }
.mw-sheet-error {
  margin: 0;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--mw-radius-sm);
  font-size: 12.5px;
  color: color-mix(in oklab, var(--mw-danger) 75%, var(--mw-text));
  background: color-mix(in oklab, var(--mw-danger) 9%, transparent);
}
.mw-sheet-error svg { flex: none; margin-top: 2px; }

.mw-sheet {
  position: absolute;
  right: 24px;
  bottom: 24px;
  z-index: 5;
  width: min(360px, calc(100% - 32px));
  max-height: calc(100% - 48px);
  overflow-y: auto;
  display: grid;
  gap: 12px;
  padding: 16px;
  border-radius: var(--mw-radius-lg);
  background: linear-gradient(var(--mw-surface-raised), var(--mw-surface-raised)), Canvas;
  border: 0.5px solid var(--mw-line-2);
  box-shadow: var(--mw-shadow-lift);
}
.mw-sheet, .mw-notice {
  opacity: 1;
  transform: none;
  transition: opacity var(--mw-normal) var(--mw-ease-out), transform var(--mw-normal) var(--mw-ease-out);
}
@starting-style {
  .mw-sheet { opacity: 0; transform: translateY(4px); }
  .mw-notice { opacity: 0; }
}
[data-mw-panel]:has(:focus-visible) .mw-sheet, [data-mw-panel]:has(:focus-visible) .mw-notice { transition: none; }
.mw-sheet .mw-notice { position: static; width: auto; box-shadow: none; }
.mw-sheet-head { display: grid; gap: 3px; }
.mw-sheet-kicker { display: inline-flex; align-items: center; gap: 6px; color: var(--mw-text-3); font-size: 11.5px; font-weight: 600; }
.mw-sheet-title { margin: 0; font-size: 14px; font-weight: 620; overflow-wrap: anywhere; }
.mw-sheet-targets { display: grid; gap: 4px; }
.mw-target {
  all: unset;
  cursor: pointer;
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: 4px 10px;
  padding: 8px 10px;
  border-radius: var(--mw-radius-sm);
  border: 0.5px solid var(--mw-line-1);
}
@media (hover: hover) and (pointer: fine) { .mw-target:hover { background: color-mix(in oklab, var(--mw-tone) 9%, transparent); border-color: color-mix(in oklab, var(--mw-tone) 45%, var(--mw-line-1)); } }
.mw-target .mw-chip-dot { background: var(--mw-tone); }
.mw-target-state { font-weight: 600; }
.mw-target-lane { color: var(--mw-text-3); font-size: 12px; }
.mw-target-note { grid-column: 2 / -1; color: var(--mw-warn-text); font-size: 11.5px; }
.mw-sheet-target { margin: 0; display: inline-flex; align-items: center; gap: 8px; font-weight: 600; }
.mw-sheet-target .mw-chip-dot { background: var(--mw-tone); }
.mw-sheet-label { font-size: 12px; color: var(--mw-text-2); font-weight: 550; }
.mw-reason {
  box-sizing: border-box;
  width: 100%;
  min-height: 72px;
  resize: vertical;
  padding: 8px 10px;
  border-radius: var(--mw-radius-sm);
  border: 0.5px solid var(--mw-line-2);
  background: var(--mw-surface);
  color: var(--mw-text);
  font: inherit;
}
.mw-reason:focus-visible { outline: var(--mw-focus-width) solid var(--mw-focus-color); outline-offset: 1px; }
.mw-sheet-order { display: flex; gap: 6px; }
.mw-sheet-actions { display: flex; justify-content: flex-end; gap: 8px; }
.mw-sheet-empty { margin: 0; color: var(--mw-text-2); font-size: 12.5px; }

/* ---- resolve attention: footer controls, confirmation, inbox ---------- */
/* The footer holds one group per command surface the server published: the
   move button, and the resolve actions this card's capability names. */
.mw-attention-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.mw-attention-actions .mw-button { flex: 1 1 auto; width: auto; justify-content: center; }
.mw-attention-missing {
  flex: 1 0 100%;
  margin: 0;
  color: var(--mw-warn-text);
  font-size: 11.5px;
  line-height: 1.4;
}
.mw-attention-body { margin: 2px 0 0; font-size: 11.5px; font-weight: 450; }
.mw-attention-derived { color: var(--mw-text-3); font-weight: 500; }
.mw-decisions { margin-top: 20px; display: grid; gap: 4px; }
.mw-decisions-title { display: inline-flex; align-items: center; gap: 6px; margin: 0; font-size: 12px; font-weight: 650; color: var(--mw-text-2); }
.mw-decisions-note { margin: 4px 0 0; color: var(--mw-text-3); font-size: 12px; }
.mw-decisions-note[data-mw-tone="danger"] { color: color-mix(in oklab, var(--mw-danger) 75%, var(--mw-text)); }
.mw-decision {
  display: grid;
  gap: 8px;
  margin-top: 14px;
  padding: 10px;
  border-radius: var(--mw-radius-sm);
  background: var(--mw-fill-quiet);
  border: 0.5px solid var(--mw-line-1);
}
.mw-decision-question { margin: 0; font-size: 12.5px; font-weight: 550; overflow-wrap: anywhere; }
.mw-decision-label { display: block; color: var(--mw-text-3); font-size: 11px; font-weight: 600; }
.mw-decision-choices { display: flex; flex-wrap: wrap; gap: 6px; }
.mw-decision-choice {
  all: unset;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 4px 10px;
  border-radius: var(--mw-radius-sm);
  border: 0.5px solid var(--mw-line-2);
  background: var(--mw-surface);
  color: var(--mw-text);
  font-size: 12.5px;
  font-weight: 550;
  overflow-wrap: anywhere;
}
@media (hover: hover) and (pointer: fine) { .mw-decision-choice:hover { background: var(--mw-hover); } }
.mw-decision-choice[aria-pressed="true"] { border-color: var(--mw-accent); background: color-mix(in oklab, var(--mw-accent) 12%, var(--mw-surface)); }
.mw-decision-choice[disabled] { cursor: default; opacity: .5; }
.mw-decision-reason { display: grid; gap: 6px; }
.mw-decision-reason .mw-button { justify-self: start; }
.mw-decisions-result { margin: 10px 0 0; font-size: 12px; color: var(--mw-text-2); }
.mw-decisions-result[data-mw-tone="success"] { color: color-mix(in oklab, var(--mw-success) 70%, var(--mw-text)); }
.mw-decisions-result[data-mw-tone="danger"] { color: color-mix(in oklab, var(--mw-danger) 75%, var(--mw-text)); }

/* ---- waiting on a person ---------------------------------------------- */
.mw-waiting {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  justify-self: start;
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in oklab, var(--mw-warn) 12%, transparent);
  color: var(--mw-warn-text);
  font-size: 11.5px;
  font-weight: 570;
}

/* ---- whole-board states ---------------------------------------------- */
.mw-state {
  flex: 1 1 auto;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 10px;
  padding: 48px 24px;
  text-align: center;
}
.mw-state-art { color: var(--mw-tone); margin-bottom: 6px; }
.mw-state-title { margin: 0; font-size: 17px; font-weight: 650; }
.mw-state-body { margin: 0; max-width: 46ch; color: var(--mw-text-2); }
.mw-skeleton { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 12px; padding: 16px 24px; }
.mw-skeleton > div { height: 180px; border-radius: var(--mw-radius-lg); background: var(--mw-fill-quiet); animation: mw-shimmer 1.4s var(--mw-ease) infinite alternate; }
.mw-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

/* ---- responsive: follow the panel, not the window --------------------- */
@container mw-board (max-width: ${inspector}px) {
  .mw-inspector-seat { position: absolute; inset: 0; width: auto; pointer-events: none; }
  .mw-inspector-seat > aside { display: none; }
  .mw-inspector { pointer-events: auto; }
}
@container mw-board (max-width: ${list}px) {
  [data-mw-panel] { overflow-x: hidden; }
  .mw-head { padding: 14px 12px 12px; gap: 10px; }
  .mw-head-row { gap: 10px; }
  .mw-head-tools { gap: 8px; }
  .mw-search { flex: 1 1 100%; max-width: 100%; }
  .mw-banner { margin: 10px 12px 0; grid-template-columns: auto 1fr; }
  .mw-banner .mw-button { grid-column: 2; justify-self: start; }
  .mw-bulk-bar, .mw-bulk-results { margin: 10px 12px 0; max-width: calc(100% - 24px); padding: 10px 12px; }
  .mw-bulk-actions { width: 100%; }
  .mw-bulk-actions .mw-button { flex: 1 1 auto; justify-content: center; }
  .mw-notice { left: 12px; right: 12px; bottom: 12px; width: auto; max-width: calc(100% - 24px); }
  .mw-sheet { left: 12px; right: 12px; bottom: 12px; width: auto; max-width: calc(100% - 24px); max-height: calc(100% - 24px); }
  .mw-sheet-actions { flex-wrap: wrap; }
  .mw-lanes { grid-auto-flow: row; grid-auto-columns: auto; grid-auto-rows: max-content; grid-template-rows: none; grid-template-columns: minmax(0, 1fr); padding: 12px 12px 20px; overflow-y: auto; }
  .mw-lane { overflow: visible; }
  .mw-lane-head { position: sticky; top: 0; z-index: 2; background: linear-gradient(color-mix(in oklab, var(--mw-tone) 4%, var(--mw-fill-quiet)), color-mix(in oklab, var(--mw-tone) 4%, var(--mw-fill-quiet))), Canvas; }
  .mw-lane-body { overflow: visible; }
  .mw-scroll-controls { display: none; }
  .mw-inspector { width: 100%; max-width: 100%; height: 100%; max-height: 100%; margin: 0; border-radius: 0; }
  .mw-rail { flex-wrap: wrap; overflow-x: visible; padding: 0; margin: 0; }
  .mw-seg { flex: 0 1 auto; max-width: 100%; white-space: normal; min-height: 40px; padding: 6px 8px; }
  .mw-status { gap: 8px; flex-wrap: wrap; white-space: normal; }
  .mw-card-select { opacity: 1; min-width: 36px; min-height: 36px; }
  .mw-card-move { opacity: 1; min-width: 40px; min-height: 40px; }
  .mw-inspector .mw-icon-button { width: 44px; height: 44px; }
  .mw-skeleton { grid-template-columns: minmax(0, 1fr); }
}
@container mw-board (max-width: 360px) {
  .mw-head { padding: 12px 10px 10px; }
  .mw-lanes { padding: 8px 10px 16px; }
  .mw-lane-head { padding: 12px 10px 8px; }
  .mw-bulk-bar, .mw-bulk-results { margin: 8px 10px 0; max-width: calc(100% - 20px); padding: 8px 10px; }
  .mw-sheet-order { flex-wrap: wrap; }
  [data-mw-panel] .mw-button { max-width: 100%; overflow-wrap: anywhere; }
}


/* ---- stable board workspace and task inspector ----------------------- */
/* Short viewports can scroll the header away instead of losing the board. */
.mw-workspace { display: flex; flex: 1; min-height: 200px; min-width: 0; position: relative; }
.mw-lane-area { flex: 1; display: flex; min-width: 0; min-height: 0; position: relative; }
.mw-scroll-controls { position: absolute; right: 24px; bottom: 12px; display: none; gap: 4px; padding: 3px; border: 1px solid var(--mw-line-1); border-radius: 10px; background: var(--mw-surface); }
.mw-scroll-controls .mw-icon-button { width: 30px; height: 26px; font-size: 24px; line-height: 1; }
.mw-lane-area:not([data-mw-focused])::after { content: ""; display: none; pointer-events: none; position: absolute; right: 0; top: 0; bottom: 50px; width: 18px; background: linear-gradient(90deg, transparent, var(--mw-bg)); }
.mw-inspector-seat { flex: 0 0 360px; width: 360px; min-width: 0; padding: 16px 24px 24px 0; }
.mw-inspector { margin: 0; padding: 0; min-width: 0; height: 100%; display: flex; flex-direction: column; border-radius: var(--mw-radius-md); border: 1px solid var(--mw-line-2); background: linear-gradient(var(--mw-surface), var(--mw-surface)), Canvas; color: var(--mw-text); box-shadow: var(--mw-shadow); font: inherit; opacity: 1; transform: translateX(0); transition: opacity .2s var(--mw-ease-out), transform .2s var(--mw-ease-out); }
dialog.mw-inspector { position: fixed; inset: 16px 16px 16px auto; width: min(420px, calc(100% - 32px)); max-width: calc(100% - 32px); max-height: calc(100% - 32px); height: calc(100% - 32px); margin: auto; }
dialog.mw-inspector::backdrop { background: color-mix(in oklab, CanvasText 28%, transparent); }
.mw-inspector-head { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 18px; border-bottom: 1px solid var(--mw-line-1); }
.mw-inspector-head > div { display: grid; gap: 4px; }
.mw-inspector-eyebrow { font-size: 11px; font-weight: 600; color: var(--mw-text-2); }
.mw-inspector-scroll { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; scrollbar-width: none; padding: 20px 18px; }
.mw-inspector-title { margin: 0 0 22px; font-size: 20px; font-weight: 620; line-height: 1.35; overflow-wrap: anywhere; }
.mw-inspector-reason { display: grid; gap: 8px; margin: 0 0 20px; padding: 12px; border-radius: var(--mw-radius-sm); background: var(--mw-fill-quiet); overflow-wrap: anywhere; }
.mw-inspector .mw-attention { margin-bottom: 20px; }
.mw-inspector .mw-details { border: 0; padding: 0; font-size: 13px; }
.mw-inspector .mw-details dl { gap: 6px; }
.mw-inspector .mw-details dt:not(:first-child) { margin-top: 16px; }
.mw-inspector-actions { flex: none; display: grid; gap: 8px; padding: 14px 18px; border-top: 1px solid var(--mw-line-1); }
.mw-inspector-actions > .mw-button { justify-content: center; width: 100%; box-sizing: border-box; min-height: 36px; }
.mw-inspector-seat[data-mw-closing] .mw-inspector { opacity: 0; transform: translateX(12px); transition-duration: .15s; }
.mw-confirmation { pointer-events: none; position: absolute; inset: -1px; border: 2px solid var(--mw-success); border-radius: inherit; background: color-mix(in oklab, var(--mw-success) 8%, transparent); opacity: 0; }
@starting-style { .mw-inspector { opacity: 0; transform: translateX(12px); } }
@container mw-board (max-width: ${inspector}px) {
  .mw-inspector-seat { position: absolute; inset: 0; width: auto; padding: 0; pointer-events: none; }
}
@container mw-board (max-width: ${strip}px) and (min-width: ${BOARD_LIST_MAX_WIDTH_PX}px) {
  .mw-lanes { grid-template-columns: repeat(var(--mw-lane-count, 6), minmax(264px, 1fr)); overflow-x: auto; padding-bottom: 52px; }
  .mw-scroll-controls { display: flex; }
  .mw-lane-area:not([data-mw-focused])::after { display: block; }
}
@container mw-board (max-width: ${list}px) {
  .mw-scroll-controls, .mw-lane-area::after { display: none !important; }
  dialog.mw-inspector { inset: 0; width: 100%; max-width: 100%; height: 100%; max-height: 100%; border-radius: 0; }
  .mw-inspector-head { padding-top: max(16px, env(safe-area-inset-top)); }
  .mw-inspector-actions { padding-bottom: max(14px, env(safe-area-inset-bottom)); }
}

@media (any-hover: none), (any-pointer: coarse) {
  .mw-card-move, .mw-card-select { opacity: 1; }
  .mw-card-select { min-width: 44px; min-height: 44px; }
  [data-mw-panel] .mw-icon-button { min-width: 44px; min-height: 44px; }
  [data-mw-panel] .mw-button, .mw-seg, .mw-search-input, .mw-target, .mw-decision-choice { min-height: 44px; }
  .mw-reason, .mw-search-input { font-size: 16px; }
}

/* ---- motion and contrast preferences ---------------------------------- */
@keyframes mw-progress { from { transform: translateX(-100%); } to { transform: translateX(250%); } }
@keyframes mw-shimmer { from { opacity: .55; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  [data-mw-panel] *, [data-mw-panel] *::before, [data-mw-panel] *::after {
    animation: none !important;
    transition: none !important;
    scroll-behavior: auto !important;
  }
}
@media (prefers-contrast: more) {
  [data-mw-panel] {
    --mw-line-1: var(--mw-line-3);
    --mw-line-2: var(--mw-line-3);
    --mw-text-3: var(--mw-text-2);
    --mw-text-dim: var(--mw-text-2);
    --mw-focus-width: 3px;
    --mw-focus-color: CanvasText;
  }
  .mw-card, .mw-lane, .mw-bulk-bar, .mw-bulk-results, .mw-bulk-item, .mw-search-input, .mw-card-select { border-width: 1px; border-color: var(--mw-line-3); }
  .mw-card[data-mw-selected] { box-shadow: inset 0 0 0 2px var(--mw-accent); border-color: var(--mw-accent); }
  .mw-chip, .mw-lane-count { border: 1px solid var(--mw-tone); }
  .mw-lane[data-mw-drop="legal"] { box-shadow: inset 0 0 0 2px var(--mw-accent); }
}
@media (forced-colors: active) {
  [data-mw-panel] :focus-visible { outline: 3px solid Highlight; outline-offset: 2px; }
  .mw-card, .mw-lane, .mw-banner, .mw-chip, .mw-seg, .mw-decision, .mw-waiting, .mw-decisions, .mw-bulk-bar, .mw-bulk-results, .mw-bulk-item, .mw-search-input, .mw-card-select, .mw-button, .mw-button-primary { border: 1px solid CanvasText; }
  .mw-card[data-mw-selected] { border: 2px solid Highlight; }
  .mw-card[data-mw-selected] .mw-card-select, .mw-card-select[aria-checked="true"], .mw-card-select[aria-pressed="true"] { background: Highlight; color: HighlightText; forced-color-adjust: none; }
  .mw-seg-bar, .mw-chip-dot, .mw-pulse, .mw-lane-head::before { background: Highlight; forced-color-adjust: none; }
  .mw-seg[aria-pressed="true"] { outline: 2px solid Highlight; }
  .mw-lane[data-mw-drop="legal"] { outline: 2px dashed Highlight; }
  .mw-sheet, .mw-notice, .mw-target, .mw-decision-choice { border: 1px solid CanvasText; }
  .mw-drop-line { background: Highlight; forced-color-adjust: none; }
  .mw-seg[data-mw-drop="legal"] { outline: 2px dashed Highlight; }
}
`
