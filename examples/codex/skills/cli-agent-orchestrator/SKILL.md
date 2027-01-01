---
name: cli-agent-orchestrator
description: Orchestrate and monitor local Antigravity CLI (`agy`), Pi CLI (`pi`), and Codex CLI (`codex`) workers via the `cli-agent` MCP server with persistent named sessions, dual-transport live terminal monitoring, and direct CLI takeover commands. Use when delegating implementation, review, or parallel tasks to Antigravity or Pi from Codex Desktop / Codex CLI.
---

# CLI Agent Orchestrator (Codex Skill)

Use the `cli-agent` MCP server to dispatch, monitor, continue, and hand off work across local **Antigravity CLI (`agy`)**, **Pi CLI (`pi`)**, and **Codex CLI (`codex`)** workers.

## Workflow

1. **Check available runtimes (when uncertain)**:
   - Call `list_agents` to confirm `agy`, `pi`, and `codex` availability and versions.

2. **Start or continue a requirement-scoped named session**:
   - Always derive a descriptive `session_name` from the requirement/module (e.g. `payments-webhook-fix`, `ui-settings-panel`). Never use generic names like `task1` or `test`.
   - Call `start_worker` with:
     - `agent`: `"agy"` | `"pi"` | `"codex"`
     - `cwd`: existing absolute directory path
     - `session_name`: requirement name (omit only when `ephemeral: true`)
     - `prompt`: clear task instructions and acceptance criteria
     - Agent-specific options when needed:
       - `agy`: `permission_mode` (`"plan"` | `"accept-edits"` | `"auto"`), `effort`, `model`, `sandbox: "read-only"`
       - `pi`: `tools` (e.g. `"read,grep,find,ls"`), `effort`, `model`, `no_mcp`, `no_extensions`
       - `codex`: `sandbox`, `effort`, `model`, `review`
   - Calling `start_worker` or `resume_worker` again with the same `(agent, session_name)` automatically continues the persisted session and inherits saved restrictions.

3. **Open the live monitor panel**:
   - Call `open_monitor` so the user can inspect the live terminal stream.
   - If the host does not render inline MCP Apps, call `open_monitor({ start_web: true })` (or `{ open_browser: true }`) and surface the returned `web_url` (`http://127.0.0.1:<port>/?token=...`).

4. **Track completion and iterate on the same session**:
   - Use `wait_worker({ worker_ids: [...], mode: "any" | "all", wait_sec: 60 })` to block efficiently instead of tight polling loops, or `get_worker({ worker_id })` for spot checks.
   - For follow-up fixes or reviews on the same requirement, reuse the same `session_name` via `resume_worker` (or `start_worker`).
   - Use `stop_worker({ worker_id })` to cancel stalled/unneeded runs cleanly.

5. **Always expose takeover commands to the user**:
   - Include `session_name`, `worker_id`, current status, and copyable takeover command:
     - Antigravity: `agy --conversation <session_id>`
     - Pi: `pi --session <session_id>`
     - Codex: `codex resume <session_id>`
   - Mention `cli-agent-web --open` (browser terminal monitor) or `cli-agent-watch` (CLI dashboard) when helpful.
