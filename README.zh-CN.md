# cli-agent-mcp

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/运行时依赖-0-brightgreen)](#)
[![CI](https://github.com/1ceS1amese/cli-agent-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/1ceS1amese/cli-agent-mcp/actions/workflows/ci.yml)

[English](./README.md) | 简体中文

**cli-agent-mcp** 是一个**零运行时外部依赖**的轻量化 stdio MCP 服务、Antigravity 侧边栏实时终端监控面板（**MCP App**）及命令行监控工具，用于编排本地 **Codex CLI**（`codex`）与 **Pi CLI**（`pi`），并实现**跨重启持久化的命名会话**与原生 CLI 可见性。

---

## 核心特性

- **零外部运行时依赖**：基于 Node.js `>=22.13` 内置 `node:sqlite` 与单文件预编译 MCP App（`src/ui/monitor.html`），克隆即用，无需 `npm install`。
- **SQLite 持久化命名会话（多实例并发安全）**：
  - 使用 `runs/state.sqlite`（`WAL` 模式 + `busy_timeout = 5000`）持久化命名会话和 Worker 快照。
  - 多个 MCP 实例并发共享同一状态库互不覆盖，通过 `BEGIN IMMEDIATE` 实现跨进程同名会话互斥锁，支持跨实例 `wait_worker` / `stop_worker`，并在进程异常退出后自动清理僵尸 `running` 状态。
- **Codex CLI 与 Pi CLI 原生可见 & 随时人工接管**：
  - **Codex CLI**：自动同步 `session_name` 到 `~/.codex/session_index.jsonl` 与 `~/.codex/state_5.sqlite`，可直接通过 `codex resume`、`codex resume "<session_name>"` 或 `codex agents` 辨识并接管。
  - **Pi CLI**：创建会话时写入 `--session-id <slug>` 与 `--name <session_name>`，续跑时复用 `--session <session_id>`，可直接在 `pi --resume` 中按原名看到并接管。
- **侧边栏实时终端流监控面板（MCP App）**：
  - 通过 `open_monitor`（`ui://cli-agent/monitor.html`）在 Antigravity 侧边栏打开 **CLI Agent 监控**。
  - 默认展示类 Windows Terminal / PowerShell 7 实时终端流视图：单行可滚动会话标签页、命令执行 / 文件变更 / 思考过程 / 打字机回复增量流（`_monitor_stream`）、底部 `PS>` 直接发送后续指令（`_monitor_send_prompt`）、一键在本地 **PowerShell 7 / Windows Terminal** 接管会话（`_monitor_open_shell`）。
  - 具备旧版后端自动降级渲染与明确报错提示，不留空白。
- **独立命令行实时监控**：
  - 在任意终端执行 `cli-agent-watch`（或 `npm run watch`）查看与 MCP 服务端完全一致的实时状态。

---

## 环境要求

- **Node.js `>= 22.13.0`**（需内置 `node:sqlite`）
- 本机已安装并登录至少一个受支持的 CLI：
  - [Codex CLI](https://github.com/openai/codex)（`codex`）
  - [Pi CLI](https://github.com/badlogic/pi-mono)（`pi`）

---

## 安装与部署

### 方式一：通过 GitHub Release 安装包全局部署（推荐）

从 [Releases](https://github.com/1ceS1amese/cli-agent-mcp/releases) 下载 `cli-agent-mcp-0.4.0.tgz`，或直接用 npm 全局安装：

```bash
npm install -g https://github.com/1ceS1amese/cli-agent-mcp/releases/download/v0.4.0/cli-agent-mcp-0.4.0.tgz
```

安装后即可直接使用两个全局命令：
- `cli-agent-mcp` — stdio MCP 服务端入口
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
