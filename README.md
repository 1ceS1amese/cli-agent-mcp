# cli-agent-mcp

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)](#)
[![CI](https://github.com/1ceS1amese/cli-agent-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/1ceS1amese/cli-agent-mcp/actions/workflows/ci.yml)

English | [简体中文](./README.zh-CN.md)

**cli-agent-mcp** is a lightweight, **zero-runtime-dependency** universal stdio MCP server, dual-transport live terminal monitor (**MCP App + Local Web Monitor**), and CLI watcher for orchestrating local **Codex CLI** (`codex`), **Pi CLI** (`pi`), and **Antigravity CLI** (`agy`) workers with **persistent named sessions** across **Codex Desktop, Antigravity, Claude Desktop, Cursor, and Windsurf**.

---

## Highlights

- **Universal Agent Adapter Registry (`src/adapters/registry.mjs`)**:
  - Built-in first-class adapters for **Codex CLI** (`codex`), **Pi CLI** (`pi`), and **Antigravity CLI** (`agy` via `--output-format stream-json` + `--conversation <id>` + `--mode accept-edits|auto|plan`).
  - Dynamic agent catalog drives MCP schemas and UI filter chips automatically—adding another CLI agent requires only registering a new adapter.
- **Zero External Runtime Dependencies**: Runs directly on Node.js `>=22.13` using built-in `node:sqlite`, `node:http`, `node:child_process`, and a prebuilt single-file UI bundle (`src/ui/monitor.html`).
- **SQLite-Backed Persistent Named Sessions (Multi-Instance Safe)**:
  - Persists named sessions and worker snapshots in `runs/state.sqlite` (`WAL` + `busy_timeout = 5000`).
  - Concurrent MCP server instances share the same SQLite index without overwriting each other, enforce cross-process session locks (`BEGIN IMMEDIATE`), support cross-instance `wait_worker` / `stop_worker`, and automatically reconcile orphaned `running` states after crashes.
- **Native CLI Visibility & Takeover**:
  - **Codex CLI**: Syncs `session_name` into `~/.codex/session_index.jsonl` and `~/.codex/state_5.sqlite` (`codex resume`, `codex resume "<session_name>"`).
  - **Pi CLI**: Passes `--session-id <slug>` and `--name <session_name>` (`pi --resume`, `pi --session <id>`).
  - **Antigravity CLI (`agy`)**: Maps `session_name` to `conversation_id` in `state.sqlite` for deterministic continuation and direct takeover (`agy --conversation <id>` / `agy -r <id>`), while stripping parent `ANTIGRAVITY_CONVERSATION_ID` to avoid cross-session leakage.
- **Identical Live Terminal Monitor on Every Host (Dual Transport)**:
  - **Track A — Multi-Host MCP Apps (SEP-1865)**: Declares standard `_meta.ui.resourceUri`, OpenAI/Codex `_meta["openai/outputTemplate"]`, and Antigravity `com.google.antigravity/ui` side-pane entrypoints.
  - **Track B — Built-in Loopback Web Monitor (`cli-agent-web` / `open_monitor({ open_browser: true })`)**: Zero-dependency `127.0.0.1` HTTP server with random 128-bit token auth, strict Origin checking, and tool allowlisting—serving the **exact same `monitor.html` UI** in any browser for Codex Desktop, Cursor, or terminal workflows.
- **Standalone Terminal Watcher**:
  - Run `cli-agent-watch` (or `npm run watch`) in any terminal to view the exact same reconciled SQLite state.

---

## Requirements

- **Node.js `>= 22.13.0`** (uses built-in `node:sqlite`)
- At least one supported local agent CLI installed and signed in:
  - [Codex CLI](https://github.com/openai/codex) (`codex`)
  - [Pi CLI](https://github.com/badlogic/pi-mono) (`pi`)
  - Google Antigravity CLI (`agy`)

---

## Installation & Deployment

### Option 1: Install from GitHub Release Tarball (Recommended for Global CLI)

Download `cli-agent-mcp-0.5.2.tgz` from the [Releases](https://github.com/1ceS1amese/cli-agent-mcp/releases) page, or install directly via npm:

```bash
npm install -g https://github.com/1ceS1amese/cli-agent-mcp/releases/download/v0.5.2/cli-agent-mcp-0.5.2.tgz
```

This exposes three global commands:
- `cli-agent-mcp` — stdio MCP server entrypoint
- `cli-agent-web` — local loopback Web Monitor (`cli-agent-web --open`)
- `cli-agent-watch` — live terminal dashboard

> **Tip**: When installed globally, set `CLI_AGENT_MCP_RUNS_DIR` in your MCP client config (e.g., `~/.cli-agent-mcp/runs`) so persistent SQLite state survives package upgrades.

### Option 2: Clone from Source (Zero `npm install` Required)

```bash
git clone https://github.com/1ceS1amese/cli-agent-mcp.git
cd cli-agent-mcp
npm test
```

No `npm install` is needed to run the MCP server, terminal watcher, or prebuilt Monitor UI.

---

## MCP Client Configuration

### Codex Desktop / Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.cli-agent]
command = "cli-agent-mcp"
# Or with a git clone:
# command = "node"
# args = ["/path/to/cli-agent-mcp/src/mcp-server.mjs"]

[mcp_servers.cli-agent.env]
CLI_AGENT_MCP_RUNS_DIR = "/path/to/your-home/.cli-agent-mcp/runs"
# Optional: auto-expose a loopback Web Monitor URL on every open_monitor call
CLI_AGENT_WEB_AUTO = "1"
```

From Codex Desktop, you can now orchestrate **Antigravity (`agent: "agy"`)**, **Pi (`agent: "pi"`)**, and nested **Codex** workers with named session persistence, and view the identical live terminal monitor either inline (MCP Apps) or via `open_monitor({ open_browser: true })` / `cli-agent-web --open`.

#### Companion Codex Prompt Rules & Skill Templates

To teach Codex Desktop / Codex CLI the same requirement-based `session_name`, session reuse, and live monitor workflow, ready-to-use templates are included under [`examples/codex/`](./examples/codex):
- **Global / Project Instructions**: append [`examples/codex/AGENTS.md`](./examples/codex/AGENTS.md) (or Chinese version [`examples/codex/AGENTS.zh-CN.md`](./examples/codex/AGENTS.zh-CN.md)) into `~/.codex/AGENTS.md` (or your project's `AGENTS.md`).
- **Codex Skill**: copy [`examples/codex/skills/cli-agent-orchestrator`](./examples/codex/skills/cli-agent-orchestrator) into `~/.codex/skills/cli-agent-orchestrator`.
- **Config snippet**: [`examples/codex/config.toml.example`](./examples/codex/config.toml.example).

### Antigravity Desktop / CLI, Claude Desktop, Cursor, Windsurf (`mcp_config.json`)

Add to your `mcp_config.json` (or via `agy mcp add`):

**Using global install:**
```json
{
  "mcpServers": {
    "cli-agent": {
      "command": "cli-agent-mcp",
      "env": {
        "CLI_AGENT_MCP_RUNS_DIR": "/path/to/your-home/.cli-agent-mcp/runs"
      }
    }
  }
}
```

**Using a local git clone:**
```json
{
  "mcpServers": {
    "cli-agent": {
      "command": "node",
      "args": ["/path/to/cli-agent-mcp/src/mcp-server.mjs"]
    }
  }
}
```

The same stdio configuration works in **Claude Desktop**, **Cursor**, **Windsurf**, and any other MCP-compatible host.

### Optional: Companion Antigravity Rule Plugin

To instruct Antigravity agents to consistently name, reuse, and monitor sessions per design requirement, copy the template plugin from [`examples/antigravity-plugin/cli-agent-guide`](./examples/antigravity-plugin/cli-agent-guide) into your Antigravity plugins directory (`~/.gemini/config/plugins/cli-agent-guide`).

---

## Terminal Watcher Usage

```bash
# Live dashboard (refreshes every 1s)
cli-agent-watch
# or from repo root:
npm run watch

# Print a one-shot reconciled snapshot
cli-agent-watch --once

# Filter by session, worker, interval, or custom runs directory
cli-agent-watch --session auth-token-refactor --interval 1500
cli-agent-watch --worker codex-20261231000000-a1b2 --once
cli-agent-watch --runs-dir ~/.cli-agent-mcp/runs --once
```

---

## MCP Tools

| Tool | Required Params | Purpose |
| :--- | :--- | :--- |
| `list_agents` | — | Detect local Codex, Pi, and Antigravity (`agy`) binaries, versions, and capabilities |
| `start_worker` | `agent`, `cwd`, `session_name`* | Start or automatically continue a named session (`*` optional only when `ephemeral: true`); supports `new_session`, `model`, `effort`, `sandbox`, `permission_mode` (`agy`: `accept-edits`/`auto`/`plan`), `tools`, `review`, `review_uncommitted`, `review_base`, `no_mcp`, `no_extensions`, `timeout_sec`, `wait_sec` |
| `resume_worker` | `prompt` + (`session_name` \| `worker_id` \| `session_id`) | Continue a persisted named session (across restarts) or historical worker, preserving saved restrictions (`sandbox`, `permission_mode`, `tools`, `model`, `effort`) and enforcing `cwd` consistency |
| `get_worker` | `worker_id` | Inspect live or persisted status, active tools, timeline events, output, usage, stderr tail, CLI takeover commands, and log paths |
| `wait_worker` | `worker_ids` | Wait for `any` or `all` workers up to `wait_sec` (1..120), including remote workers owned by other MCP instances |
| `list_workers` | — | List unified running and recent workers across instances (`status`, `agent`, `session_name`, `limit`) |
| `list_sessions` | — | List persisted named sessions with run counts, `permission_mode`, reconciled status, and copyable `codex resume` / `pi --session` / `agy --conversation` commands |
| `delete_session` | `session_name` | Unbind a non-running named session from `state.sqlite` (preserves native CLI transcripts on disk) |
| `stop_worker` | `worker_id` | Terminate a running worker and its child process tree immediately (signals the owning instance via SQLite cross-instance) |
| `open_monitor` | — | Open/refresh the interactive **CLI Agent Monitor** (MCP App in supported hosts; supports `start_web` and `open_browser` for the built-in loopback Web Monitor) |
| `_monitor_snapshot` | — | App-only internal tool (`visibility: ["app"]`) for tab/session list sync and filtered detail loading |
| `_monitor_stream` | `worker_id` | App-only internal tool (`visibility: ["app"]`) returning incremental cursor-paginated terminal stream entries and live buffers |
| `_monitor_open_shell` | `worker_id` \| `session_name` | App-only internal tool (`visibility: ["app"]`) launching the session directly in Windows Terminal / PowerShell 7 |
| `_monitor_send_prompt` | `prompt` + (`session_name` \| `worker_id`) | App-only internal tool (`visibility: ["app"]`) to continue an idle session directly from the side-pane `PS>` bar |

---

## Session Lifecycle Semantics

| Operation | Behavior |
| :--- | :--- |
| **First `start_worker` with `session_name`** | Creates a new session bound to `(agent, session_name)` and `cwd`, syncs display name to native CLI metadata, sets `run_count = 1`. |
| **Repeated `start_worker` / `resume_worker` with same `session_name`** | Automatically continues the same `session_id` across restarts, increments `run_count`, inherits saved `sandbox`, `tools`, `no_mcp`, `no_extensions`, `model`, `effort`, `label`, and `skip_git_repo_check` unless overridden. Rejects mismatched `cwd` and blocks concurrent runs across processes. |
| **`start_worker` with `new_session: true`** | Resets `session_id`, `session_file`, `run_count` (`1`), `recent_worker_ids`, and all saved config fields cleanly. |
| **New session fails before emitting `session_id`** | Records `status = "failed"`, `session_id = null`, `last_error`. Subsequent `resume_worker(session_name)` refuses to silently fall back to an older session. |
| **`start_worker` with `ephemeral: true`** | Runs strictly in-memory for the current process only: never writes to `state.sqlite` or disk `.jsonl`/`.stderr.log` files, cannot be resumed, leaves zero persisted trace after restart. |
| **Resuming a historical `worker_id` after rebind/delete** | Continues the historical run detached (`detached_from_session_name`) without overwriting or resurrecting named session bindings. Conflicting `worker_id` + `session_name` / `session_id` / `cwd` combinations are rejected. |

---

## Environment Variables

- **Codex discovery**: `CODEX_BIN` > newest discovered semver across `PATH`, `WindowsApps/OpenAI.Codex`, and `%LOCALAPPDATA%\OpenAI\Codex\bin`.
- **Pi discovery**: `PI_LAUNCHER` > `PI_BIN` > `~/.pi/agent/bin/pi-launcher.js` (with `PI_NODE` or `%LOCALAPPDATA%\pi-node\current\node.exe`) > `PATH`.
- **Antigravity (`agy`) discovery**: `AGY_BIN` > `PATH` > `%LOCALAPPDATA%\agy\bin\agy.exe` / `~/.local/bin/agy`.
- **Storage, Web Monitor & UI**:
  - `CLI_AGENT_MCP_RUNS_DIR`: override SQLite & log directory (default `./runs`)
  - `CLI_AGENT_WEB_AUTO=1`: automatically start the embedded loopback Web Monitor on `open_monitor` and return `web_url`
  - `CLI_AGENT_WEB_PORT`: fixed loopback port for the embedded Web Monitor (default `0`, random free port)
  - `CLI_AGENT_APP_HTML`: override Monitor HTML path for live UI iteration
  - `CLI_AGENT_UI_BUILD_NODE_MODULES`: path to build-only `node_modules` containing `esbuild` and `@modelcontextprotocol/ext-apps` when running `npm run build:ui`
  - `CLI_AGENT_MCP_SKIP_NATIVE_SYNC=1`: disable syncing session names into `~/.codex`
  - `CODEX_HOME` / `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`: honored during native CLI session lookup & sync

---

## Development, Testing & Rebuilding the UI

```bash
# Run offline self-test suite (consumes zero model tokens)
npm test

# Opt-in live E2E test against real Codex CLI
RUN_LIVE_E2E=1 npm test

# Rebuild single-file src/ui/monitor.html after editing src/ui/monitor-app.js
# Install build-only dependencies in a separate scratch directory to keep this repo zero-dep:
mkdir -p /tmp/cli-agent-ui-build && cd /tmp/cli-agent-ui-build
npm init -y && npm install esbuild @modelcontextprotocol/ext-apps
CLI_AGENT_UI_BUILD_NODE_MODULES=/tmp/cli-agent-ui-build/node_modules npm run build:ui --prefix /path/to/cli-agent-mcp
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [CHANGELOG.md](./CHANGELOG.md) for details.

---

## Security & Privacy Notes

- This MCP server executes local CLI agents in the requested `cwd`; only connect trusted local MCP clients.
- All CLI parameters (`session_name`, `model`, `effort`, `tools`, `session_id`, `review_base`, absolute `cwd`) are strictly validated server-side; Windows `.cmd`/`.bat` shims reject shell metacharacters across arguments and pass Pi prompts via `.prompt.md` + `@file`.
- Non-ephemeral logs in `runs/` contain prompts and model outputs and rotate automatically to at most **30** managed log groups (protecting active runs across all instances). Keep `runs/` excluded from version control (already in `.gitignore`).

---

## License

This project is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0-only)** — see the [LICENSE](./LICENSE) file for the full text.
