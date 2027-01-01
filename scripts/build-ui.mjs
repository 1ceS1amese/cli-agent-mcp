import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const ENTRY_JS = path.join(PROJECT_ROOT, "src", "ui", "monitor-app.js");
const OUT_HTML = path.join(PROJECT_ROOT, "src", "ui", "monitor.html");

const nodePaths = [
  process.env.CLI_AGENT_UI_BUILD_NODE_MODULES,
  path.join(PROJECT_ROOT, "node_modules"),
].filter(Boolean);

const require = createRequire(import.meta.url);
function resolveEsbuild() {
  for (const dir of nodePaths) {
    const candidate = path.join(dir, "esbuild");
    if (fs.existsSync(candidate)) return require(candidate);
  }
  return require("esbuild");
}

const esbuild = resolveEsbuild();

const bundle = await esbuild.build({
  entryPoints: [ENTRY_JS],
  bundle: true,
  minify: true,
  charset: "utf8",
  format: "esm",
  target: ["es2022"],
  write: false,
  nodePaths,
});

const jsCode = bundle.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");

const CSS = `
:root {
  color-scheme: light dark;
  --bg: var(--color-background-primary, light-dark(#f8f9fc, #1a1b26));
  --bg-2: var(--color-background-secondary, light-dark(#eef1f7, #24283b));
  --bg-3: var(--color-background-tertiary, light-dark(#e3e7f2, #1f2335));
  --fg: var(--color-text-primary, light-dark(#1f2335, #c0caf5));
  --fg-2: var(--color-text-secondary, light-dark(#565f89, #9aa5ce));
  --fg-3: var(--color-text-tertiary, light-dark(#6c7599, #737aa2));
  --border: var(--color-border-primary, light-dark(#d5dae8, #363c58));
  --accent: var(--color-text-info, light-dark(#2e7de9, #7aa2f7));
  --ok: var(--color-text-success, light-dark(#2b6e56, #9ece6a));
  --warn: var(--color-text-warning, light-dark(#8c6c3e, #e0af68));
  --err: var(--color-text-danger, light-dark(#c64343, #f7768e));
  --think: light-dark(#6852a5, #bb9af7);
  --term-bg: light-dark(#151823, #11131c);
  --term-surface: light-dark(#1c2030, #171a26);
  --term-border: light-dark(#2b3148, #272c42);
  --term-fg: #c0caf5;
  --term-muted: #737aa2;
  --term-cyan: #7dcfff;
  --term-green: #9ece6a;
  --term-amber: #e0af68;
  --term-red: #f7768e;
  --term-purple: #bb9af7;
  --font-sans: var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
  --font-mono: ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
}

* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-sans);
  font-size: 12.5px;
  line-height: 1.45;
  overflow: hidden;
}

#app { height: 100%; }
.mono { font-family: var(--font-mono); }
.num { font-variant-numeric: tabular-nums; }

.workbench {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

/* Top bar */
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 7px 10px;
  background: var(--bg-2);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.brand { display: flex; align-items: center; gap: 7px; min-width: 0; }
.brand-title { font-size: 13px; font-weight: 600; white-space: nowrap; }

.running-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--bg-3);
  color: var(--fg-2);
  border: 1px solid var(--border);
  white-space: nowrap;
}
.running-pill.is-active {
  color: var(--ok);
  border-color: color-mix(in srgb, var(--ok) 45%, var(--border));
}

.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  display: inline-block;
  flex-shrink: 0;
}

.controls { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }

.segmented {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg-3);
}
.seg-btn {
  border: 0;
  background: transparent;
  color: var(--fg-2);
  padding: 3px 8px;
  font-size: 11px;
  cursor: pointer;
  font-family: inherit;
}
.seg-btn.active {
  background: color-mix(in srgb, var(--accent) 20%, var(--bg-2));
  color: var(--accent);
  font-weight: 600;
}

.toggle-wrap {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--fg-2);
  cursor: pointer;
  user-select: none;
}
.toggle-wrap input { accent-color: var(--accent); margin: 0; }

.btn-mini, .btn-danger, .chip-mini {
  border: 1px solid var(--border);
  background: var(--bg-2);
  color: var(--fg);
  border-radius: 5px;
  padding: 3px 7px;
  font-size: 11px;
  cursor: pointer;
  font-family: inherit;
  white-space: nowrap;
}
.btn-mini:hover:not(:disabled), .chip-mini:hover { border-color: var(--accent); }
.btn-mini:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-ghost { background: transparent; color: var(--fg-2); }
.btn-accent {
  background: color-mix(in srgb, var(--accent) 18%, var(--bg-2));
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  color: var(--accent);
  font-weight: 600;
}
.btn-danger {
  background: color-mix(in srgb, var(--err) 16%, var(--bg-2));
  border-color: color-mix(in srgb, var(--err) 55%, var(--border));
  color: var(--err);
}
.chip-mini {
  padding: 2px 6px;
  font-size: 10.5px;
  color: var(--fg-2);
}
.chip-mini.active {
  background: color-mix(in srgb, var(--accent) 18%, var(--bg-2));
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}

/* Windows Terminal style single-row scrollable tabstrip */
.tabstrip-row {
  display: flex;
  align-items: stretch;
  gap: 6px;
  padding: 0 8px;
  background: var(--bg-3);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  min-height: 33px;
}

.tablist {
  display: flex;
  align-items: stretch;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
  scroll-snap-type: inline proximity;
  scrollbar-width: none;
}
.tablist::-webkit-scrollbar { display: none; }

.tabs-empty {
  display: flex;
  align-items: center;
  font-size: 11px;
  color: var(--fg-3);
  padding: 0 4px;
}

.session-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  max-width: 210px;
  padding: 6px 9px;
  border: 0;
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: 11.5px;
  cursor: pointer;
  scroll-snap-align: start;
}
.session-tab:hover {
  color: var(--fg);
  background: color-mix(in srgb, var(--bg-2) 60%, transparent);
}
.session-tab[aria-selected="true"] {
  color: var(--fg);
  background: var(--bg);
}
.session-tab[aria-selected="true"]::after {
  content: "";
  position: absolute;
  inset: auto 0 0 0;
  border-block-end: 2px solid var(--accent);
}
.session-tab:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.tab-label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--fg-3);
}
.tab-dot.status-running {
  background: var(--accent);
  animation: pulse 1.1s ease-in-out infinite;
}
.tab-dot.status-completed { background: var(--ok); }
.tab-dot.status-failed, .tab-dot.status-timed_out { background: var(--err); }
.tab-dot.status-stopped { background: var(--warn); }

.tabstrip-filters {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
  padding-left: 6px;
  border-left: 1px solid var(--border);
}

.agent-pill {
  font-size: 9.5px;
  font-weight: 700;
  padding: 0 5px;
  line-height: 16px;
  border-radius: 4px;
  flex-shrink: 0;
}
.agent-codex {
  background: color-mix(in srgb, var(--ok) 18%, var(--bg-3));
  color: var(--ok);
}
.agent-pi {
  background: color-mix(in srgb, var(--accent) 18%, var(--bg-3));
  color: var(--accent);
}
.agent-agy {
  background: color-mix(in srgb, #bb9af7 20%, var(--bg-3));
  color: #bb9af7;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  flex-shrink: 0;
  background: var(--bg-3);
  color: var(--fg-2);
}
.status-running { color: var(--accent); }
.status-completed { color: var(--ok); }
.status-failed, .status-timed_out { color: var(--err); }
.status-stopped { color: var(--warn); }

/* Terminal sub-toolbar */
.term-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
  padding: 5px 10px;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.term-toolbar-left, .term-toolbar-right {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.run-select {
  background: var(--bg-2);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 2px 6px;
  font-size: 11px;
  font-family: var(--font-mono);
}

/* Immersive Terminal Stage */
.term-stage {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--term-bg);
}

.term-screen {
  --scrollbar-thumb: #414868;
  --scrollbar-track: #11131c;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 10px 12px 18px;
  background: var(--term-bg);
  color: var(--term-fg);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
  scrollbar-width: thin;
  scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
}
@supports not (scrollbar-color: auto) {
  .term-screen { scrollbar-width: auto; }
  .term-screen::-webkit-scrollbar { width: 8px; height: 8px; }
  .term-screen::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border-radius: 4px; }
  .term-screen::-webkit-scrollbar-track { background: var(--scrollbar-track); }
}

.t-banner {
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--term-border);
}
.t-banner-cmd {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: baseline;
  word-break: break-all;
}
.t-ps-cwd { color: var(--term-cyan); font-weight: 600; }
.t-banner-line { color: #e2e8ff; }
.t-banner-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 3px;
  font-size: 10.5px;
  color: var(--term-muted);
}
.t-compat-notice {
  margin-top: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid rgba(224, 175, 104, 0.35);
  background: rgba(224, 175, 104, 0.09);
  color: #e0af68;
  font-size: 11px;
  line-height: 1.45;
}
.t-compat-notice.is-err {
  border-color: rgba(247, 118, 142, 0.35);
  background: rgba(247, 118, 142, 0.09);
  color: #f7768e;
}

.t-log { display: flex; flex-direction: column; gap: 5px; }
.t-live { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }

.t-empty {
  color: var(--term-muted);
  padding: 20px 6px;
  text-align: center;
}

.t-ts {
  color: #565f89;
  font-size: 10.5px;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}

.t-turn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 6px;
  padding: 2px 0;
  font-size: 10.5px;
  color: var(--term-muted);
  border-bottom: 1px dashed var(--term-border);
}

.t-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  word-break: break-word;
}
.t-turn-done { color: var(--term-green); font-size: 11px; }
.t-sys { color: var(--term-muted); font-size: 11px; }
.t-sys-mark { color: var(--term-cyan); }
.t-ok { color: var(--term-green); font-weight: 700; }
.t-ps-sym { color: var(--term-cyan); font-weight: 700; flex-shrink: 0; }
.t-tool-sym { color: #7aa2f7; flex-shrink: 0; }
.t-cmd-text { color: #c0caf5; word-break: break-all; }
.t-cmd-start .t-cmd-text { color: #e0e8ff; }

.t-block {
  background: var(--term-surface);
  border: 1px solid var(--term-border);
  border-radius: 6px;
  padding: 5px 8px;
}
.t-block > summary {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.t-block > summary::-webkit-details-marker { display: none; }
.t-block > summary::before {
  content: "▸";
  color: var(--term-muted);
  font-size: 10px;
  transition: transform 0.1s ease;
}
.t-block[open] > summary::before { transform: rotate(90deg); }
.t-sum-text {
  flex: 1 1 auto;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: #dbe4ff;
}

.t-block-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
  font-size: 11px;
  color: var(--term-muted);
}

.t-pre {
  margin: 5px 0 0;
  padding: 6px 8px;
  background: #0d0f17;
  border-radius: 4px;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.48;
  color: #b7c2ef;
  max-height: 320px;
  overflow-y: auto;
}
.t-pre-think { color: #a99bd6; background: #141322; }
.t-pre-assistant { color: #e6ecff; background: #131826; max-height: none; }
.t-prose {
  white-space: pre-wrap;
  word-break: break-word;
  color: #b9d3ff;
  font-family: var(--font-sans);
  font-size: 12px;
}

.t-user { border-left: 2px solid var(--term-cyan); }
.t-prompt-mark { color: var(--term-cyan); font-weight: 700; }
.t-thinking { border-left: 2px solid var(--term-purple); }
.t-think-tag { color: var(--term-purple); font-size: 10.5px; font-weight: 600; flex-shrink: 0; }
.is-hidden-thinking { display: none; }

.t-cmd { border-left: 2px solid var(--term-cyan); }
.t-file { border-left: 2px solid var(--term-green); }
.t-tool { border-left: 2px solid #7aa2f7; }
.t-block.is-err { border-left: 2px solid var(--term-red); }
.t-assistant { border-left: 2px solid var(--term-green); }
.t-commentary { border-left: 2px solid #7aa2f7; background: #141928; }
.t-error { border-left: 2px solid var(--term-red); background: #24141c; color: #ffb4c2; }

.t-icon { color: var(--term-cyan); font-weight: 700; flex-shrink: 0; }
.t-file .t-icon { color: var(--term-green); }
.t-code {
  font-size: 10px;
  font-weight: 700;
  padding: 0 5px;
  border-radius: 3px;
  flex-shrink: 0;
}
.t-ok-badge { background: #1e3528; color: var(--term-green); }
.t-err-badge { background: #3d1c27; color: var(--term-red); }
.t-dur { color: var(--term-muted); font-size: 10.5px; flex-shrink: 0; font-variant-numeric: tabular-nums; }
.t-agent-tag { color: #7aa2f7; font-weight: 600; font-size: 11px; }
.t-agent-tag.is-final { color: var(--term-green); }

.t-warn { color: var(--term-amber); font-size: 11.5px; }
.t-warn-tag {
  background: #362a16;
  color: var(--term-amber);
  padding: 0 5px;
  border-radius: 3px;
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
}

.t-live-tool {
  background: #141b2d;
  border: 1px solid #2b3c63;
  border-radius: 6px;
  padding: 6px 8px;
}
.t-live-tool-head {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--term-cyan);
}
.t-live-tool-name { font-weight: 700; flex-shrink: 0; }
.t-live-tool-title {
  flex: 1 1 auto;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: #dbe4ff;
}
.t-live-wait {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--term-muted);
  padding: 4px 2px;
}

.spinner {
  width: 10px;
  height: 10px;
  border: 2px solid #36456c;
  border-top-color: var(--term-cyan);
  border-radius: 50%;
  animation: spin 0.75s linear infinite;
  flex-shrink: 0;
}
@keyframes spin { to { transform: rotate(360deg); } }

.cursor-block {
  display: inline-block;
  color: var(--term-cyan);
  animation: blink 1s steps(2, start) infinite;
}
@keyframes blink { 50% { opacity: 0; } }

.pulse {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--term-cyan);
  flex-shrink: 0;
  animation: pulse 1.2s ease-in-out infinite;
}
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }

.scroll-bottom-pill {
  position: absolute;
  right: 16px;
  bottom: 12px;
  border: 1px solid var(--accent);
  background: #1a2138;
  color: #dbe4ff;
  border-radius: 999px;
  padding: 4px 11px;
  font-size: 11px;
  cursor: pointer;
  font-family: inherit;
}

/* Bottom interactive composer bar */
.composer-bar {
  flex-shrink: 0;
  padding: 6px 10px;
  background: var(--bg-2);
  border-top: 1px solid var(--border);
}
.composer-form {
  display: flex;
  align-items: center;
  gap: 6px;
}
.composer-prompt {
  color: var(--accent);
  font-weight: 700;
  font-size: 12px;
  flex-shrink: 0;
}
.composer-input {
  flex: 1 1 auto;
  min-width: 0;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 5px 8px;
  font-size: 12px;
}
.composer-input:focus {
  outline: none;
  border-color: var(--accent);
}
.composer-running {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11.5px;
  color: var(--fg-2);
  padding: 3px 2px;
}
.running-hint-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Overview mode */
.overview-wrap {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 12px 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  scrollbar-width: thin;
  scrollbar-color: var(--border) transparent;
}
.col-heading {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--fg-3);
  margin-bottom: 6px;
}
.sessions-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 8px;
}
@container (min-width: 680px) {
  .sessions-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.session-card {
  background: var(--bg-2);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 9px 10px;
  cursor: pointer;
}
.session-card:hover { border-color: var(--accent); }
.session-card.selected {
  border-color: var(--accent);
  box-shadow: inset 2px 0 0 var(--accent);
}
.card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.card-title-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.session-name { font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.meta-line { display: flex; gap: 5px; font-size: 11px; color: var(--fg-3); margin-top: 4px; }
.sync-ok { color: var(--ok); }
.cwd-line {
  font-size: 11px;
  color: var(--fg-3);
  font-family: var(--font-mono);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 2px;
}
.preview-line {
  font-size: 11.5px;
  color: var(--fg-2);
  margin-top: 5px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.err-line { font-size: 11px; color: var(--err); margin-top: 4px; }
.active-tool-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
  padding: 4px 7px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-3));
  color: var(--accent);
  font-size: 11px;
}
.card-actions { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }

.workers-list { display: flex; flex-direction: column; gap: 5px; }
.worker-row {
  width: 100%;
  text-align: left;
  background: var(--bg-2);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 7px 9px;
  color: var(--fg);
  cursor: pointer;
  font-family: inherit;
}
.worker-row:hover { border-color: var(--accent); }
.worker-row.selected { border-color: var(--accent); }
.worker-row-main { display: flex; align-items: center; gap: 6px; }
.worker-title {
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.worker-row-sub {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 4px;
  font-size: 11px;
  color: var(--fg-3);
}
.tag-reuse {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--ok) 18%, var(--bg-3));
  color: var(--ok);
  flex-shrink: 0;
}

.empty-state, .empty-card {
  padding: 20px 14px;
  text-align: center;
  color: var(--fg-3);
}

.toast {
  position: fixed;
  right: 12px;
  bottom: 52px;
  background: var(--bg-2);
  color: var(--fg);
  border: 1px solid var(--accent);
  border-radius: 7px;
  padding: 6px 11px;
  font-size: 11.5px;
  opacity: 0;
  transform: translateY(6px);
  pointer-events: none;
  transition: opacity 0.16s ease, transform 0.16s ease;
  max-width: calc(100vw - 24px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  z-index: 20;
}
.toast.show { opacity: 1; transform: translateY(0); }

@media (prefers-reduced-motion: reduce) {
  .spinner, .pulse, .tab-dot.status-running, .cursor-block { animation: none; }
}
`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CLI Agent 监控</title>
  <style>${CSS}</style>
</head>
<body>
  <div id="app"><div class="empty-state">正在加载 CLI Agent 实时终端监控…</div></div>
  <script type="module">${jsCode}</script>
</body>
</html>
`;

fs.writeFileSync(OUT_HTML, html, "utf8");
console.log(`Built ${OUT_HTML} (${Buffer.byteLength(html, "utf8")} bytes)`);
