# cli-agent MCP Orchestration Rules for Codex Desktop & Codex CLI

When using the `cli-agent` MCP server from **Codex Desktop** or **Codex CLI** to orchestrate external local CLI agents (**Antigravity CLI `agy`**, **Pi CLI `pi`**, or secondary **Codex CLI `codex`** workers), follow these rules:

1. **Assign a descriptive `session_name` per requirement (Required)**:
   - For all non-ephemeral tasks (`ephemeral !== true`), always pass `session_name` to `start_worker`.
   - Use an independent, recognizable name tied to the requirement or module (e.g. `auth-token-refactor`, `dashboard-ui-redesign`, `fix-timeout-524`). Never use throwaway placeholders such as `test1`, `task`, or `run`.
   - Persistent names are stored in SQLite (`session_name ↔ session_id` / `conversation_id`) and synced natively into Pi CLI (`--session-id` + `--name`) and Codex CLI (`session_index.jsonl` + `state_5.sqlite`).

2. **Strictly reuse the same session for the same requirement**:
   - Follow-up fixes, reviews, debugging, and incremental changes for the same requirement MUST reuse the exact same `(agent, session_name)` via `start_worker` or `resume_worker(session_name=...)` so context and permissions are preserved across turns and MCP restarts.
   - Only allocate a new `session_name` (or explicitly pass `new_session: true`) when switching to an unrelated requirement or when the user asks for a clean context.

3. **Choose the right agent and least-privilege flags**:
   - **`agy` (Antigravity CLI)**: Ideal for delegating tasks to Antigravity models/workflows. Set `permission_mode` explicitly (`"plan"` for read-only analysis, `"accept-edits"` for file edits, `"auto"` for autonomous execution) and optionally `sandbox: "read-only"` when no writes should occur.
   - **`pi` (Pi CLI)**: Ideal for fast secondary implementation, frontend iteration, or parallel verification. Restrict read-only runs with `tools: "read,grep,find,ls"`.
   - **`codex`**: Only spawn nested Codex workers when parallelizing isolated modules; avoid recursive self-delegation on the same directory.
   - Always pass an absolute `cwd` and match the original `cwd` on follow-up turns.

4. **Surface live monitor UI & manual takeover commands**:
   - When launching or resuming long-running workers, call `open_monitor` (pass `start_web: true` or `open_browser: true` if Codex Desktop does not mount the inline MCP App panel) so the user can watch the live terminal stream, send follow-ups from the `PS>` bar, or take over in PowerShell 7.
   - In every progress report, include:
     - Active `session_name` and `worker_id`
     - Copyable CLI takeover command:
       - Antigravity: `agy --conversation <session_id>` (or `agy -r <session_id>`)
       - Pi: `pi --session <session_id>` (or `pi --resume`)
       - Codex: `codex resume <session_id>` (or `codex resume "<session_name>"`)
     - Local monitor options: `web_url` (if started), `cli-agent-web --open`, or `cli-agent-watch`.
