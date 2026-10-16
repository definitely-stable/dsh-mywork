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
 * @module
 */

import { BOARD_LIST_MAX_WIDTH_PX, BOARD_STRIP_MAX_WIDTH_PX } from './board/layout.ts'

/** Tag identity of the injected style element. */
export const STYLE_TAG_ID = '@dsh-mywork/web/board.css'

const strip = BOARD_STRIP_MAX_WIDTH_PX - 0.02
const list = BOARD_LIST_MAX_WIDTH_PX - 0.02

/** The stylesheet text. */
export const BOARD_CSS = `
[data-mw-panel] {
  --mw-bg: var(--dsw-alias-bg-base, Canvas);
  --mw-surface: var(--dsw-alias-bg-layer-1, Canvas);
  --mw-surface-raised: var(--dsw-specific-input-major, var(--mw-surface));
  --mw-fill-quiet: var(--dsw-alias-bg-module-platform, color-mix(in oklab, CanvasText 4%, Canvas));
  --mw-text: var(--dsw-alias-label-primary, CanvasText);
  --mw-text-2: var(--dsw-alias-label-secondary, color-mix(in oklab, CanvasText 72%, Canvas));
  --mw-text-3: var(--dsw-alias-label-tertiary, GrayText);
  --mw-text-dim: var(--dsw-alias-label-caption, GrayText);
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
  --mw-focus-width: var(--dsw-focus-ring-width, 2px);
  --mw-focus-color: var(--dsw-focus-ring-color, var(--mw-accent));
  --mw-radius-sm: var(--dsw-radius-sm, 8px);
  --mw-radius-md: var(--dsw-radius-md, 12px);
  --mw-radius-lg: var(--dsw-radius-lg, 16px);
  --mw-shadow: var(--dsw-elevation-soft, 0 1px 2px color-mix(in oklab, CanvasText 8%, transparent));
  --mw-shadow-lift: var(--dsw-elevation-panel, 0 6px 18px color-mix(in oklab, CanvasText 12%, transparent));
  --mw-font: var(--ds-font-family, system-ui, sans-serif);
  --mw-ease: var(--ds-ease-in-out, cubic-bezier(.4, 0, .2, 1));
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

.mw-card-toggle { all: unset; cursor: pointer; border-radius: 4px; }
.mw-card-toggle:focus-visible, [data-mw-panel] button:focus-visible, [data-mw-panel] [tabindex]:focus-visible {
  outline: var(--mw-focus-width) solid var(--mw-focus-color);
  outline-offset: 2px;
}

/* ---- header ---------------------------------------------------------- */
.mw-head {
  flex: none;
  display: grid;
  gap: 14px;
  padding: 20px 24px 16px;
  border-bottom: 0.5px solid var(--mw-line-1);
}
.mw-head-row { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.mw-title { margin: 0; font-size: 20px; font-weight: 650; letter-spacing: -0.01em; line-height: 1.2; }
.mw-subtitle { margin: 2px 0 0; color: var(--mw-text-3); font-size: 12.5px; }
.mw-status { display: flex; align-items: center; gap: 12px; color: var(--mw-text-3); font-size: 12px; white-space: nowrap; }
.mw-link-state { display: inline-flex; align-items: center; gap: 6px; color: var(--mw-text-2); font-weight: 550; }
.mw-pulse { width: 8px; height: 8px; border-radius: 50%; background: var(--mw-tone); box-shadow: 0 0 0 3px color-mix(in oklab, var(--mw-tone) 22%, transparent); }
[data-mw-link="live"] .mw-pulse { animation: mw-breathe 2.4s var(--mw-ease) infinite; }
.mw-status-sep { width: 1px; height: 12px; background: var(--mw-line-2); }

/* ---- flow rail: the one loud element --------------------------------- */
.mw-rail { display: flex; align-items: stretch; gap: 10px; min-width: 0; }
.mw-rail-track { flex: 1 1 auto; display: flex; gap: 3px; min-width: 0; }
.mw-rail-exits { flex: 0 1 26%; display: flex; gap: 3px; padding-left: 10px; border-left: 0.5px dashed var(--mw-line-2); }
.mw-rail-exits .mw-seg { min-width: 96px; }
.mw-seg {
  all: unset;
  position: relative;
  flex: var(--mw-weight, 1) 1 0;
  min-width: 64px;
  container: mw-seg / inline-size;
  display: grid;
  grid-template-rows: auto auto;
  align-content: end;
  gap: 6px;
  padding: 8px 10px 0;
  cursor: pointer;
  border-radius: var(--mw-radius-sm);
  color: var(--mw-text-2);
  transition: background var(--mw-fast) var(--mw-ease), flex-grow var(--mw-normal) var(--mw-ease);
}
.mw-seg:hover { background: var(--mw-hover); }
.mw-seg:active { background: var(--mw-pressed); }
.mw-seg-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-width: 0; }
.mw-seg-label { font-size: 12px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mw-seg-count { font-size: 22px; font-weight: 680; line-height: 1; color: var(--mw-text); letter-spacing: -0.02em; }
.mw-seg[data-mw-empty] .mw-seg-count { color: var(--mw-text-dim); }
.mw-seg-bar {
  height: 8px;
  margin: 0 -10px;
  border-radius: 4px;
  background: var(--mw-tone);
  overflow: hidden;
  position: relative;
}
.mw-seg[data-mw-empty] .mw-seg-bar { background: color-mix(in oklab, var(--mw-tone) 22%, var(--mw-fill-quiet)); }
.mw-seg[data-mw-live] .mw-seg-bar::after {
  content: "";
  position: absolute;
  inset: 0;
  background: repeating-linear-gradient(115deg, transparent 0 8px, color-mix(in oklab, var(--mw-surface) 38%, transparent) 8px 14px);
  background-size: 200% 100%;
  animation: mw-flow 1.6s linear infinite;
}
.mw-seg[aria-pressed="true"] { background: color-mix(in oklab, var(--mw-tone) 10%, transparent); color: var(--mw-text); }
.mw-seg[aria-pressed="true"] .mw-seg-bar { box-shadow: 0 0 0 2px color-mix(in oklab, var(--mw-tone) 35%, transparent); }
.mw-rail[data-mw-focus] .mw-seg[aria-pressed="false"] { opacity: .55; }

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
  background: color-mix(in oklab, var(--mw-tone) 9%, var(--mw-surface));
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
  transition: background var(--mw-fast) var(--mw-ease);
}
.mw-button:hover { background: var(--mw-hover); }
.mw-button:active { background: var(--mw-pressed); }

/* ---- lanes ----------------------------------------------------------- */
.mw-lanes {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(var(--mw-lane-count, 7), minmax(0, 1fr));
  gap: 12px;
  padding: 16px 24px 24px;
  overflow: auto;
}
.mw-lane {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-radius: var(--mw-radius-lg);
  background: color-mix(in oklab, var(--mw-tone) 4%, var(--mw-fill-quiet));
  border: 0.5px solid var(--mw-line-1);
}
.mw-lane-head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: 8px;
  padding: 14px 14px 10px;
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
.mw-lane-label { margin: 0; font-weight: 620; font-size: 13px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mw-lane-count {
  min-width: 24px;
  padding: 1px 7px;
  border-radius: 999px;
  text-align: center;
  font-size: 12px;
  font-weight: 650;
  color: var(--mw-text-2);
  background: color-mix(in oklab, var(--mw-tone) 14%, transparent);
}
.mw-lane-hint { grid-column: 1 / -1; display: inline-flex; align-items: center; gap: 5px; color: var(--mw-warn-text); font-size: 11.5px; font-weight: 550; }
.mw-lane-body { display: flex; flex-direction: column; gap: 8px; padding: 2px 10px 12px; }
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
  gap: 8px;
  padding: 11px 12px 10px;
  border-radius: var(--mw-radius-md);
  background: var(--mw-surface);
  border: 0.5px solid var(--mw-line-1);
  box-shadow: var(--mw-shadow);
  cursor: pointer;
  transition: box-shadow var(--mw-normal) var(--mw-ease), border-color var(--mw-fast) var(--mw-ease), transform var(--mw-normal) var(--mw-ease);
}
.mw-card:hover { border-color: var(--mw-line-2); box-shadow: var(--mw-shadow-lift); }
.mw-card[data-mw-card-expanded] { border-color: color-mix(in oklab, var(--mw-tone) 45%, var(--mw-line-2)); box-shadow: var(--mw-shadow-lift); }
.mw-card[data-mw-live] { overflow: hidden; }
.mw-card[data-mw-live]::before {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  height: 2px;
  background: linear-gradient(90deg, transparent, var(--mw-tone), transparent);
  background-size: 50% 100%;
  background-repeat: no-repeat;
  animation: mw-scan 2.2s var(--mw-ease) infinite;
}
.mw-card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.mw-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 2px 8px 2px 7px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  color: color-mix(in oklab, var(--mw-tone) 70%, var(--mw-text));
  background: color-mix(in oklab, var(--mw-tone) 13%, transparent);
  white-space: nowrap;
}
.mw-chip-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--mw-tone); flex: none; }
.mw-priority { display: inline-flex; align-items: flex-end; gap: 2px; height: 12px; color: var(--mw-text-2); }
.mw-priority i { display: block; width: 3px; border-radius: 1px; background: var(--mw-line-2); }
.mw-priority i:nth-child(1) { height: 4px; }
.mw-priority i:nth-child(2) { height: 7px; }
.mw-priority i:nth-child(3) { height: 10px; }
.mw-priority i:nth-child(4) { height: 12px; }
.mw-priority i[data-mw-on] { background: currentColor; }
.mw-priority[data-mw-urgent] { color: var(--mw-danger); }
.mw-card-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 560;
  line-height: 1.4;
  color: var(--mw-text);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.mw-card[data-mw-card-expanded] .mw-card-title { -webkit-line-clamp: unset; }
.mw-card-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; color: var(--mw-text-3); font-size: 11.5px; }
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
.mw-details dl { margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; }
.mw-details dt { color: var(--mw-text-3); }
.mw-details dd { margin: 0; overflow-wrap: anywhere; }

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
.mw-skeleton { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 12px; padding: 16px 24px; }
.mw-skeleton > div { height: 180px; border-radius: var(--mw-radius-lg); background: var(--mw-fill-quiet); animation: mw-shimmer 1.4s var(--mw-ease) infinite alternate; }
.mw-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

/* ---- responsive: follow the panel, not the window --------------------- */
@container mw-board (max-width: ${strip}px) {
  .mw-lanes {
    grid-template-columns: none;
    grid-auto-flow: column;
    grid-auto-columns: minmax(250px, 72cqi);
    scroll-snap-type: x proximity;
    overscroll-behavior-x: contain;
  }
  .mw-lane { scroll-snap-align: start; }
  .mw-seg { min-width: 52px; }
}
@container mw-board (max-width: ${list}px) {
  .mw-head { padding: 16px 16px 12px; }
  .mw-banner { margin: 12px 16px 0; grid-template-columns: auto 1fr; }
  .mw-banner .mw-button { grid-column: 2; justify-self: start; }
  .mw-lanes { grid-auto-flow: row; grid-auto-columns: auto; grid-auto-rows: max-content; grid-template-columns: minmax(0, 1fr); padding: 12px 16px 20px; }
  .mw-lane-head { position: static; }
  .mw-rail { flex-direction: column; }
  .mw-rail-exits { padding-left: 0; border-left: 0; }
  .mw-skeleton { grid-template-columns: minmax(0, 1fr); }
}

@container mw-seg (max-width: 96px) {
  .mw-seg-label { display: none; }
}

/* ---- motion and contrast preferences ---------------------------------- */
@keyframes mw-flow { from { background-position: 0 0; } to { background-position: -28px 0; } }
@keyframes mw-scan { 0% { background-position: -50% 0; } 100% { background-position: 150% 0; } }
@keyframes mw-breathe { 0%, 100% { box-shadow: 0 0 0 3px color-mix(in oklab, var(--mw-tone) 22%, transparent); } 50% { box-shadow: 0 0 0 5px color-mix(in oklab, var(--mw-tone) 8%, transparent); } }
@keyframes mw-shimmer { from { opacity: .55; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  [data-mw-panel] *, [data-mw-panel] *::before, [data-mw-panel] *::after {
    animation: none !important;
    transition: none !important;
  }
}
@media (prefers-contrast: more) {
  [data-mw-panel] { --mw-line-1: var(--mw-line-3); --mw-line-2: var(--mw-line-3); --mw-text-3: var(--mw-text-2); --mw-text-dim: var(--mw-text-2); }
  .mw-chip, .mw-lane-count { border: 1px solid var(--mw-tone); }
}
@media (forced-colors: active) {
  .mw-card, .mw-lane, .mw-banner, .mw-chip, .mw-seg { border: 1px solid CanvasText; }
  .mw-seg-bar, .mw-chip-dot, .mw-pulse, .mw-lane-head::before { background: Highlight; forced-color-adjust: none; }
  .mw-seg[aria-pressed="true"] { outline: 2px solid Highlight; }
}
`
