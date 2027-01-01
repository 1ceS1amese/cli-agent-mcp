# cli-agent-mcp

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/运行时依赖-0-brightgreen)](#)
[![CI](https://github.com/1ceS1amese/cli-agent-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/1ceS1amese/cli-agent-mcp/actions/workflows/ci.yml)

[English](./README.md) | 简体中文

**cli-agent-mcp** 是一个**零运行时外部依赖**的通用 stdio MCP 服务、双轨实时终端监控面板（**MCP App + 内置本地 Web Monitor**）及命令行监控工具，用于跨 **Codex Desktop、Antigravity、Claude Desktop、Cursor、Windsurf** 等任意 MCP 宿主统一编排本地 **Codex CLI**（`codex`）、**Pi CLI**（`pi`）与 **Antigravity CLI**（`agy`），并实现**跨重启持久化的命名会话**与原生态 CLI 接管。

---

## 核心特性

- **通用 Agent Adapter 注册架构（`src/adapters/registry.mjs`）**：
  - 原生内置 **Codex CLI（`codex`）**、**Pi CLI（`pi`）** 与 **Antigravity CLI（`agy`，基于 `--output-format stream-json` + `--conversation <id>` + `--mode accept-edits|auto|plan`）**。
  - 前端筛选标签和 MCP 参数枚举均由 Adapter 注册表动态驱动，未来接入 Claude Code 等任意 CLI Agent 只需新增一个 Adapter。
- **零外部运行时依赖**：基于 Node.js `>=22.13` 内置 `node:sqlite`、`node:http` 与单文件预编译 UI（`src/ui/monitor.html`），克隆即用，无需 `npm install`。
- **SQLite 持久化命名会话（多实例并发安全）**：
  - 使用 `runs/state.sqlite`（`WAL` 模式 + `busy_timeout = 5000`）持久化命名会话和 Worker 快照，支持跨进程互斥锁、跨实例 `wait_worker` / `stop_worker` 及崩溃后自动清理僵尸状态。
- **原生 CLI 可见 & 一键接管**：
  - **Codex CLI**：自动同步 `session_name` 到 `~/.codex/session_index.jsonl` 与 `state_5.sqlite`（`codex resume`）。
  - **Pi CLI**：创建会话时写入 `--session-id` 与 `--name`（`pi --resume` / `pi --session <id>`）。
  - **Antigravity CLI（`agy`）**：通过 `state.sqlite` 维护 `session_name ↔ conversation_id` 映射，支持同名续跑、自动清理父进程 `ANTIGRAVITY_CONVERSATION_ID` 避免嵌套串会话，并支持 `agy --conversation <id>` 一键 PowerShell 7 接管。
- **跨宿主完全一致的实时终端监控面板（双轨传输）**：
  - **轨道 A — 多宿主原生 MCP Apps（SEP-1865）**：同时声明标准 `ui://`、OpenAI/Codex `openai/outputTemplate` 与 Antigravity `com.google.antigravity/ui` 侧边栏入口。
  - **轨道 B — 内置本地 Web Monitor（`cli-agent-web` / `open_monitor({ open_browser: true })`）**：仅绑定 `127.0.0.1`、128 位随机 Token + 严格 Origin 校验 + 工具白名单，直接复用同一份 `monitor.html`——在 Codex Desktop、Cursor 或任意浏览器中呈现与 Antigravity 侧边栏像素级一致的终端流、底部 `PS>` 续跑和 PowerShell 7 接管界面。
- **独立命令行实时监控**：
  - 在任意终端执行 `cli-agent-watch`（或 `npm run watch`）查看实时状态。

---

## 环境要求

- **Node.js `>= 22.13.0`**（需内置 `node:sqlite`）
- 本机已安装并登录至少一个受支持的 CLI：
  - [Codex CLI](https://github.com/openai/codex)（`codex`）
  - [Pi CLI](https://github.com/badlogic/pi-mono)（`pi`）
  - Google Antigravity CLI（`agy`）

---

## 安装与部署

### 方式一：通过 GitHub Release 安装包全局部署（推荐）

从 [Releases](https://github.com/1ceS1amese/cli-agent-mcp/releases) 下载 `cli-agent-mcp-0.5.2.tgz`，或直接用 npm 全局安装：

```bash
npm install -g https://github.com/1ceS1amese/cli-agent-mcp/releases/download/v0.5.2/cli-agent-mcp-0.5.2.tgz
```

安装后即可直接使用三个全局命令：
- `cli-agent-mcp` — stdio MCP 服务端入口
- `cli-agent-web` — 本地回环 Web 监控面板（`cli-agent-web --open`）
- `cli-agent-watch` — 命令行实时监控面板

> **提示**：全局安装时建议在 MCP 客户端环境变量中设置 `CLI_AGENT_MCP_RUNS_DIR`（例如 `~/.cli-agent-mcp/runs`），避免升级全局包时覆盖持久化数据。

### 方式二：Git 克隆源码直接运行（零依赖，无需 `npm install`）

```bash
git clone https://github.com/1ceS1amese/cli-agent-mcp.git
cd cli-agent-mcp
npm test
```

---

## MCP 客户端接入配置

### Codex Desktop / Codex CLI（`~/.codex/config.toml`）

```toml
[mcp_servers.cli-agent]
command = "cli-agent-mcp"
# 或使用本地源码目录：
# command = "node"
# args = ["/path/to/cli-agent-mcp/src/mcp-server.mjs"]

[mcp_servers.cli-agent.env]
CLI_AGENT_MCP_RUNS_DIR = "/path/to/your-home/.cli-agent-mcp/runs"
# 可选：调用 open_monitor 时自动启动内置本地 Web 监控面板并返回 URL
CLI_AGENT_WEB_AUTO = "1"
```

在 Codex Desktop 中即可直接调用 `agent: "agy"`（Antigravity CLI）与 `agent: "pi"`，并通过 MCP Apps 内嵌面板或 `open_monitor({ open_browser: true })` / `cli-agent-web --open` 打开同款实时终端监控面板。

#### 配套 Codex 提示词规则与 Skill 模板

仓库已在 [`examples/codex/`](./examples/codex) 下内置与 Antigravity 对称的 Codex 编排提示词与技能模板：
- **全局 / 项目规则提示词**：将 [`examples/codex/AGENTS.zh-CN.md`](./examples/codex/AGENTS.zh-CN.md)（或英文版 [`examples/codex/AGENTS.md`](./examples/codex/AGENTS.md)）追加到 `~/.codex/AGENTS.md`（或项目根目录 `AGENTS.md`）。
- **Codex Skill 模板**：将 [`examples/codex/skills/cli-agent-orchestrator`](./examples/codex/skills/cli-agent-orchestrator) 复制到 `~/.codex/skills/cli-agent-orchestrator`。
- **配置片段参考**：[`examples/codex/config.toml.example`](./examples/codex/config.toml.example)。

### Antigravity Desktop / CLI（同样适用于 Claude Desktop / Cursor / Windsurf）

在 `mcp_config.json` 中添加：

**使用全局安装命令：**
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

**使用源码目录直连：**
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

### 可选：安装配套 Antigravity 规则插件模板

仓库内置了配套的 Antigravity 规则插件模板 [`examples/antigravity-plugin/cli-agent-guide`](./examples/antigravity-plugin/cli-agent-guide)，复制到 `~/.gemini/config/plugins/cli-agent-guide` 即可自动约束 Agent：按独立需求命名 `session_name`、同一需求严格复用同一会话、主动调用 `open_monitor` 并暴露接管命令。

---

## 命令行监控用法

```bash
# 实时终端看板（默认每 1 秒刷新）
cli-agent-watch
# 或在仓库目录执行：
npm run watch

# 打印一次当前收敛后的状态快照
cli-agent-watch --once

# 按会话名、Worker ID、刷新间隔或自定义目录筛选
cli-agent-watch --session auth-token-refactor --interval 1500
cli-agent-watch --worker codex-20261231000000-a1b2 --once
cli-agent-watch --runs-dir ~/.cli-agent-mcp/runs --once
```

---

## MCP 工具列表

详细参数与会话生命周期语义请参见英文主文档 [README.md](./README.md#mcp-tools)，主要包括：
- **公开编排工具（10 个）**：`list_agents`、`start_worker`、`resume_worker`、`get_worker`、`wait_worker`、`list_workers`、`list_sessions`、`delete_session`、`stop_worker`、`open_monitor`
- **监控面板内部工具（4 个，`visibility: ["app"]`）**：`_monitor_snapshot`、`_monitor_stream`、`_monitor_open_shell`、`_monitor_send_prompt`

---

## 离线测试与重建前端 UI

```bash
# 运行全部离线单元测试与集成测试（不消耗模型额度）
npm test

# 按需运行真实 Codex CLI 端到端测试
RUN_LIVE_E2E=1 npm test
```

修改 `src/ui/monitor-app.js` 后如需重新打包单文件 `src/ui/monitor.html`，请在独立临时目录安装构建依赖（`esbuild` 和 `@modelcontextprotocol/ext-apps`），再通过 `CLI_AGENT_UI_BUILD_NODE_MODULES` 运行 `npm run build:ui`，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

---

## 开源协议

本项目采用 **GNU Affero General Public License v3.0（AGPL-3.0-only）** 协议开源，详见 [LICENSE](./LICENSE)。
