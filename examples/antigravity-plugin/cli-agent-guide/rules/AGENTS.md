# cli-agent MCP Session Naming & Orchestration Rules

When invoking the `cli-agent` MCP server (orchestrating local Codex CLI, Pi CLI, and Antigravity CLI workers), follow these rules:

1. **Assign a descriptive `session_name` per design requirement (Required)**:
   - For all non-ephemeral runs (`ephemeral !== true`), always pass `session_name` to `start_worker`.
   - Choose an independent, recognizable name tied to the requirement or module (e.g., `auth-token-refactor`, `ui-theme-system`, `fix-timeout-524`). Avoid throwaway placeholders like `test1`, `task`, or `run`.
   - The name is persisted in SQLite and synced into Codex CLI (`session_index.jsonl` + `state_5.sqlite`) and Pi CLI (`--session-id` + `--name`) so the user can inspect or take over sessions directly in `codex resume`, `pi --resume`, or `agy --conversation <id>`.

2. **Strictly reuse the same session for the same requirement**:
   - Follow-ups, bug fixes, reviews, and iterations for the same requirement must reuse the exact same `session_name` via `start_worker` or `resume_worker(session_name=...)`.
   - Only create a new `session_name` (or pass `new_session: true`) when switching to a separate requirement or when the user explicitly requests a fresh context.

3. **Surface live progress and manual takeover commands**:
   - For long-running tasks, prefer calling `open_monitor` so the user can watch the live terminal stream in the Antigravity side pane (**CLI Agent 监控**), or via `open_monitor({ open_browser: true })` / `cli-agent-web --open` in a browser.
   - When reporting progress, include the active `session_name`, the copyable takeover command (`codex resume <session_id>` / `codex resume "<session_name>"`, `pi --session <session_id>`, or `agy --conversation <session_id>`), and mention `cli-agent-watch` / `npm run watch` for terminal monitoring.
