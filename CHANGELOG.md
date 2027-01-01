# Changelog

All notable changes to `cli-agent-mcp` are documented in this file.

## [0.5.0] - 2027-01-01

### Added
- **Universal Agent Adapter Registry (`src/adapters/registry.mjs`)**: Decoupled runtime discovery, CLI command builders, takeover specs, MCP schemas, and frontend filter chips into a unified adapter catalog.
- **Antigravity CLI (`agy`) First-Class Support**:
  - Full `agy --output-format stream-json` NDJSON parser (`init`, `step_update` `user_input`/`tool`/`agent_response`, `result`, `error`) and live terminal stream renderer.
  - Persistent named session mapping (`session_name ↔ conversation_id`), `--conversation <id>` continuation, `permission_mode` (`accept-edits | auto | plan`) persistence & inheritance, `--sandbox` support, PowerShell 7 takeover (`agy --conversation <id>`), and parent `ANTIGRAVITY_CONVERSATION_ID` sanitization.
- **Multi-Host Deployment & Dual-Transport Monitor (`src/web-monitor.mjs`, `cli-agent-web`)**:
  - Added OpenAI/Codex MCP Apps metadata (`openai/outputTemplate`, `openai/widgetAccessible`, `openai/resultCanProduceWidget`) alongside standard SEP-1865 `ui://` and Antigravity side-pane entrypoints.
  - Added zero-dependency loopback **Local Web Monitor** (`http://127.0.0.1:<port>`) with 128-bit random token authentication, strict Origin checks, and tool allowlisting—reusing the exact same `src/ui/monitor.html` bundle over an automatic MCP Apps / HTTP dual transport (`open_monitor({ start_web: true, open_browser: true })` or standalone `cli-agent-web --open`).

## [0.4.0] - 2026-12-31

### Added
- **Windows Terminal / PowerShell 7–style Side-Pane Terminal Monitor (`src/ui/monitor-app.js`, `src/terminal-stream.mjs`)**:
  - Single-row scrollable accessible session tabs (`role="tablist"`, arrow-key navigation) with Overview toggle.
  - Real-time incremental terminal stream (`_monitor_stream`) with strict forward cursor pagination (`after_seq`, `next_seq`, `has_more`, `reset`) and LRU disk tailing (`DiskTerminalStreamCache`) for cross-instance and post-restart workers.
  - In-pane follow-up prompt bar (`_monitor_send_prompt`) to continue idle sessions directly from the side pane.
  - One-click external **PowerShell 7 / Windows Terminal** session takeover (`_monitor_open_shell`, `src/shell-launcher.mjs`) using UTF-16LE Base64 `-EncodedCommand` and resolved CLI binaries.
  - Legacy MCP server fallback rendering and explicit error banners in `monitor-app.js`.
- **Cross-Instance Orchestration Hardening**:
  - Cross-instance `wait_worker` (SQLite polling) and `stop_worker` (`stop_requested` flag polled by owning instance).
  - Cross-instance safe log rotation protecting active workers across all instances and finalizing streams.
- **Open-Source Packaging & Release Infrastructure**:
  - GNU AGPL-3.0 license (`LICENSE`), `.gitignore`, GitHub Actions CI (`.github/workflows/ci.yml`), bilingual READMEs, companion Antigravity rule plugin template, and `npm pack` release tarball support.

### Changed
- Upgraded Codex CLI reasoning effort flag from deprecated `-c model_reasoning_effort=...` to native `--effort <LEVEL>`.
- Enforced strict `ephemeral: true` in-memory isolation (zero SQLite rows or disk `.jsonl`/`.stderr.log` traces).
- Enforced strict `resume_worker` `cwd` consistency and detached historical `worker_id` resumes so named session bindings are never overwritten or resurrected unexpectedly.
- Preserved legacy `sessions.json` on backup rename failure using a SQLite `meta` migration marker.

## [0.3.0] - 2026-12-30

### Added
- SQLite-backed multi-instance persistent named sessions (`src/session-store.mjs` via `node:sqlite` WAL mode).
- Native session name syncing for Codex CLI (`~/.codex/session_index.jsonl` + `state_5.sqlite`) and Pi CLI (`--session-id` + `--name`).
- Initial Antigravity side-pane MCP App monitor (`open_monitor`, `_monitor_snapshot`) and CLI watcher (`src/cli-monitor.mjs`).

## [0.2.0] - 2026-12-30

### Added
- Server-side JSON Schema validation, JSON-RPC batch support, notification suppression, Windows `.cmd`/`.bat` metacharacter hardening, and Pi multi-turn streaming / auto-retry recovery handling.

## [0.1.0] - 2026-12-30

### Added
- Initial zero-dependency stdio MCP server orchestrating local Codex CLI and Pi CLI workers.
