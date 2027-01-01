# cli-agent MCP 编排与会话规范（Codex Desktop / Codex CLI 版）

在 **Codex Desktop** 或 **Codex CLI** 中通过 `cli-agent` MCP 服务调度本地 **Antigravity CLI（`agy`）**、**Pi CLI（`pi`）** 或并行 **Codex CLI（`codex`）** Worker 时，必须遵守以下规范：

1. **按独立设计需求命名 `session_name`（强制）**：
   - 凡是非临时任务（`ephemeral !== true`），调用 `start_worker` 时**必须**传入 `session_name`。
   - `session_name` 必须采用**当前设计需求/功能模块对应的独立、可辨识名称**（例如 `auth-token-refactor`、`dashboard-ui-redesign`、`DeckTerm-主题系统`、`fix-timeout-524`），禁止使用无意义占位名（如 `test1`、`task`、`run`）。
   - 该名称会持久化在 SQLite 中，并同步至 Pi CLI（`--session-id` + `--name`）与 Codex CLI（`session_index.jsonl` + `state_5.sqlite`），同时建立 Antigravity 的 `session_name ↔ conversation_id` 映射，便于用户随时人工辨识与接管。

2. **同一需求严格复用同一会话（禁止重复开散落新会话）**：
   - 对同一设计需求的后续追问、联调、修 Bug、代码审查与补充实现，**必须**复用同一个 `(agent, session_name)`（再次调用 `start_worker` 或 `resume_worker(session_name=...)` 会自动续跑原会话并继承权限配置，跨 MCP 重启有效）。
   - 只有在切换到另一项独立需求或用户明确要求开启全新上下文时，才新建 `session_name` 或显式传入 `new_session: true`。

3. **合理选择 Agent 与最小权限参数**：
   - **调用反重力（`agent: "agy"`）**：需要把任务交给 Antigravity 模型或工作流时使用；按需明确指定 `permission_mode`（只读分析用 `"plan"`、代码修改用 `"accept-edits"`、完整自动执行用 `"auto"`），纯只读审查可额外传 `sandbox: "read-only"`。
   - **调用 Pi（`agent: "pi"`）**：适合并行模块开发、前端迭代或独立验证；只读审查时可传 `tools: "read,grep,find,ls"` 限制权限。
   - **调用 Codex（`agent: "codex"`）**：仅在需要并行拆分独立模块时使用，避免在同一目录无意义嵌套自调用。
   - 始终传入绝对路径 `cwd`，续跑同一会话时必须保持与原会话一致的 `cwd`。

4. **主动展示实时监控面板与人工接管命令**：
   - 启动或续跑耗时任务时，优先调用 `open_monitor`；如果当前 Codex Desktop 未自动渲染内嵌 MCP App 面板，传入 `open_browser: true`（或 `start_web: true`）拉起本地回环 Web 监控面板，向用户展示与 Antigravity 侧边栏一致的实时终端流。
   - 向用户汇报进展时，顺带列出当前 `session_name`、实时面板地址（若有 `web_url`）以及可直接复制到终端接管的命令：
     - Antigravity：`agy --conversation <session_id>`（或 `agy -r <session_id>`）
     - Pi：`pi --session <session_id>`（或 `pi --resume`）
     - Codex：`codex resume <session_id>`（或 `codex resume "<session_name>"`）
   - 提醒用户也可在终端运行 `cli-agent-web --open`（浏览器面板）或 `cli-agent-watch`（命令行看板）实时查看进展。
